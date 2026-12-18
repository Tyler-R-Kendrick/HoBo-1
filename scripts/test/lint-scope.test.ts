import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, matchesGlob, resolve } from "node:path";
import { describe, it } from "node:test";

import oxlintConfig from "../../oxlint.config.ts";
import {
	biomeBinary,
	biomeEngine,
	oxlintCommand,
	slopEngine,
} from "../lib/lint-engines.mts";
import {
	isLinted,
	NOT_LINTED_DIRECTORIES,
	NOT_LINTED_FILES,
	NOT_LINTED_GLOBS,
	NOT_LINTED_PATHS,
} from "../lib/lint-scope.mts";

const root = resolve(import.meta.dirname, "../..");
const tracked = execFileSync("git", ["ls-files"], {
	cwd: root,
	encoding: "utf8",
})
	.split("\n")
	.filter((file) => file !== "");

describe("lint scope", () => {
	it("gives Biome the same exclusions as the lint lane", () => {
		const biome = JSON.parse(readFileSync(`${root}/biome.json`, "utf8"));
		assert.deepEqual(biome.files.includes, [
			"**",
			...NOT_LINTED_PATHS.map((path) => `!${path}`),
			...NOT_LINTED_DIRECTORIES.map((directory) => `!**/${directory}`),
			...NOT_LINTED_FILES.map((file) => `!**/${file}`),
		]);
	});

	it("names only paths that exist, and leaves gitignored files to git", () => {
		const biome = JSON.parse(readFileSync(`${root}/biome.json`, "utf8"));
		assert.deepEqual(biome.vcs, {
			enabled: true,
			clientKind: "git",
			useIgnoreFile: true,
		});
		for (const path of NOT_LINTED_PATHS.filter((entry) =>
			entry.startsWith("examples/"),
		))
			assert.ok(
				tracked.some((file) => file.startsWith(`${path}/`)),
				path,
			);
		for (const file of NOT_LINTED_FILES.filter(
			(entry) => entry.startsWith("examples/") || entry.startsWith("apps/"),
		))
			assert.ok(tracked.includes(file), file);
	});

	it("gives Oxlint the same exclusions as the lint lane", () => {
		assert.deepEqual(oxlintConfig.ignorePatterns, NOT_LINTED_GLOBS);
		for (const file of tracked.filter(slopEngine(["oxlint"], []).selects))
			assert.equal(
				isLinted(file),
				!NOT_LINTED_GLOBS.some((glob) => matchesGlob(file, glob)),
				file,
			);
	});

	it("leaves out generated, vendored and copied files, and test corpora", () => {
		for (const file of [
			".claude/skills/tdd/SKILL.ts",
			".github/skills/impeccable/scripts/live.mjs",
			"packages/internal/core/kernel/src/_generated/manifest_pb.ts",
			"packages/internal/runtime/wit/src/generated/sdk/sdk.d.ts",
			"packages/internal/fleet/core/contracts/api.snapshot.d.ts",
			"tools/oxlint/anti-slop/index.ts",
			"scripts/test/fixtures/fleet-vocabulary/rule-1/docs/example.ts",
			"examples/try-site/.hobo/state.ts",
			"apps/ci/src/eff-long-wordlist.ts",
			"package.json",
		])
			assert.equal(isLinted(file), false, file);
	});

	it("lints every hand-written source tree, wherever it lives", () => {
		for (const file of [
			".github/actions/hobo-checkout/repo-checkout.mts",
			"deploy/release/train.delivery.ts",
			"oxlint.config.ts",
			"vitest.config.ts",
			"scripts/test/fixtures/provider-region-scope.ts",
			"packages/internal/core/kernel/src/index.ts",
			"apps/relay/src/_generated-assets/relay-assets.ts",
		])
			assert.equal(isLinted(file), true, file);
	});

	it("runs the platform Biome binary without the Node launcher", () => {
		const binary = biomeBinary(root);
		assert.match(binary, /@biomejs\/cli-[^/]+\/biome(?:\.exe)?$/u);
		assert.equal(biomeEngine(root, ["biome.json"]).command([])[0], binary);
		assert.equal(
			biomeBinary(root, "plan9", "mips"),
			`${root}/node_modules/.bin/biome`,
		);
		const empty = mkdtempSync(join(tmpdir(), "lint-biome-binary-"));
		try {
			assert.equal(
				biomeBinary(empty, "linux", "x64"),
				join(empty, "node_modules", ".bin", "biome"),
			);
		} finally {
			rmSync(empty, { recursive: true, force: true });
		}
	});

	it("starts Oxlint with this Node binary unless the package is missing", () => {
		assert.deepEqual(oxlintCommand(root), [
			process.execPath,
			join(root, "node_modules", "oxlint", "bin", "oxlint"),
		]);
		const empty = mkdtempSync(join(tmpdir(), "lint-oxlint-command-"));
		try {
			assert.deepEqual(oxlintCommand(empty), [
				join(empty, "node_modules", ".bin", "oxlint"),
			]);
		} finally {
			rmSync(empty, { recursive: true, force: true });
		}
	});

	it("selects for each engine exactly the files Biome processes", () => {
		const sample = [
			"oxlint.config.ts",
			"apps/site/src/styles/global.css",
			"biome.json",
			"apps/relay/src/_generated-assets/relay-assets.ts",
			"scripts/test/fixtures/fleet-vocabulary/rule-1/docs/example.ts",
			"packages/internal/fleet/core/contracts/api.snapshot.d.ts",
		].filter((file) => tracked.includes(file));
		const biome = biomeEngine(root, tracked);
		const result = spawnSync(
			biomeBinary(root),
			[
				"check",
				"--verbose",
				"--files-ignore-unknown=true",
				"--no-errors-on-unmatched",
				"--max-diagnostics=0",
				...sample,
			],
			{ cwd: root, encoding: "utf8" },
		);
		const processed = [
			...`${result.stdout}${result.stderr}`.matchAll(/^ {2}- (\S+)$/gmu),
		]
			.map((match) => match[1])
			.filter((file) => file !== "biome.json")
			.sort();
		assert.deepEqual(processed, sample.filter(biome.selects).sort());
		const slop = slopEngine(["oxlint"], tracked);
		assert.deepEqual(
			sample.filter(slop.selects),
			sample.filter(
				(file) => /\.(?:[cm]?[jt]s|[jt]sx)$/u.test(file) && isLinted(file),
			),
		);
	});
});
