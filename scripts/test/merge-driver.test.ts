import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";

import {
	CATALOG_PATH,
	collectCodes,
	renderCatalog,
} from "../ci/error-catalog.mts";

const root = resolve(import.meta.dirname, "../..");
const driver = join(root, "scripts/ci/merge-driver.mts");

const scratch: string[] = [];
after(() => {
	for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

const inherited = new Set([
	"CI",
	"HOBO_SKIP_HOOKS",
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_COMMON_DIR",
	"HOBO_MERGE_DRIVER_NESTED",
]);
const env = {
	...Object.fromEntries(
		Object.entries(process.env).filter(
			([name]) => !inherited.has(name) && !name.startsWith("GITHEAD_"),
		),
	),
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_AUTHOR_NAME: "merge-driver-test",
	GIT_AUTHOR_EMAIL: "merge-driver-test@example.invalid",
	GIT_COMMITTER_NAME: "merge-driver-test",
	GIT_COMMITTER_EMAIL: "merge-driver-test@example.invalid",
};

function git(cwd: string, args: readonly string[]) {
	return spawnSync("git", args, { cwd, encoding: "utf8", env });
}

function ok(cwd: string, args: readonly string[]): string {
	const result = git(cwd, args);
	assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
	return result.stdout.trim();
}

function put(repo: string, path: string, text: string): void {
	mkdirSync(dirname(join(repo, path)), { recursive: true });
	writeFileSync(join(repo, path), text);
}

function read(repo: string, path: string): string {
	return readFileSync(join(repo, path), "utf8");
}

function codeSource(code: string, message: string): string {
	return `export function refuse() {\n\treturn { ok: false, code: "${code}", message: "${message}" };\n}\n`;
}

function catalogOf(sources: ReadonlyMap<string, string>): string {
	return renderCatalog(collectCodes(sources));
}

function commitAll(repo: string, message: string): void {
	ok(repo, ["add", "-A"]);
	ok(repo, ["commit", "--quiet", "--no-verify", "-m", message]);
}

function repository(registerDrivers: boolean): string {
	const repo = mkdtempSync(join(tmpdir(), "hobo-merge-driver-"));
	scratch.push(repo);
	ok(repo, ["init", "--quiet", "--initial-branch=main"]);
	mkdirSync(join(repo, ".githooks"));
	mkdirSync(join(repo, "scripts", "dev"), { recursive: true });
	copyFileSync(
		join(root, "scripts/dev/ensure-hooks-path.sh"),
		join(repo, "scripts/dev/ensure-hooks-path.sh"),
	);
	copyFileSync(join(root, ".gitattributes"), join(repo, ".gitattributes"));
	put(
		repo,
		"packages/internal/ci/core/src/a.ts",
		codeSource("HOBO_CI_ALPHA", "Alpha failed."),
	);
	put(
		repo,
		CATALOG_PATH,
		catalogOf(
			new Map([
				[
					"packages/internal/ci/core/src/a.ts",
					codeSource("HOBO_CI_ALPHA", "Alpha failed."),
				],
			]),
		),
	);
	commitAll(repo, "base");
	if (registerDrivers) {
		const registered = spawnSync("sh", ["scripts/dev/ensure-hooks-path.sh"], {
			cwd: repo,
			encoding: "utf8",
			env,
		});
		assert.equal(registered.status, 0, registered.stderr);
		for (const name of ["hobo-error-catalog"]) {
			const configured = ok(repo, ["config", `merge.${name}.driver`]);
			assert.match(configured, /scripts\/ci\/merge-driver\.mts/u);
			ok(repo, [
				"config",
				`merge.${name}.driver`,
				configured.replace("scripts/ci/merge-driver.mts", driver),
			]);
		}
	}
	return repo;
}

function divergeOnCodes(repo: string): void {
	ok(repo, ["checkout", "--quiet", "-b", "side"]);
	put(
		repo,
		"packages/internal/ci/core/src/b.ts",
		codeSource("HOBO_CI_BETA", "Beta failed."),
	);
	put(
		repo,
		CATALOG_PATH,
		catalogOf(
			new Map([
				[
					"packages/internal/ci/core/src/a.ts",
					codeSource("HOBO_CI_ALPHA", "Alpha failed."),
				],
				[
					"packages/internal/ci/core/src/b.ts",
					codeSource("HOBO_CI_BETA", "Beta failed."),
				],
			]),
		),
	);
	commitAll(repo, "side adds a code");
	ok(repo, ["checkout", "--quiet", "main"]);
	put(
		repo,
		"packages/internal/ci/core/src/c.ts",
		codeSource("HOBO_CI_GAMMA", "Gamma failed."),
	);
	put(
		repo,
		CATALOG_PATH,
		catalogOf(
			new Map([
				[
					"packages/internal/ci/core/src/a.ts",
					codeSource("HOBO_CI_ALPHA", "Alpha failed."),
				],
				[
					"packages/internal/ci/core/src/c.ts",
					codeSource("HOBO_CI_GAMMA", "Gamma failed."),
				],
			]),
		),
	);
	commitAll(repo, "main adds a code");
}

describe("merge driver for the error catalog", () => {
	it("declares the catalog driver in .gitattributes", () => {
		const attributes = readFileSync(join(root, ".gitattributes"), "utf8");
		assert.match(
			attributes,
			/^docs\/ci\/errors\.md merge=hobo-error-catalog$/mu,
		);
	});

	it("without the driver, two branches that add codes conflict on the catalog", () => {
		const repo = repository(false);
		divergeOnCodes(repo);
		const merged = git(repo, ["merge", "--no-edit", "side"]);
		assert.notEqual(merged.status, 0);
		const conflicted = ok(repo, ["diff", "--name-only", "--diff-filter=U"]);
		assert.deepEqual(conflicted.split("\n").sort(), [CATALOG_PATH]);
	});

	it("with the driver, the merge resolves with a regenerated catalog", () => {
		const repo = repository(true);
		divergeOnCodes(repo);
		const merged = git(repo, ["merge", "--no-edit", "side"]);
		assert.equal(merged.status, 0, merged.stdout + merged.stderr);
		assert.equal(ok(repo, ["status", "--porcelain"]), "");
		assert.equal(
			read(repo, CATALOG_PATH),
			catalogOf(
				new Map(
					["a", "b", "c"].map((name) => [
						`packages/internal/ci/core/src/${name}.ts`,
						read(repo, `packages/internal/ci/core/src/${name}.ts`),
					]),
				),
			),
		);
		assert.match(
			read(repo, CATALOG_PATH),
			/HOBO_CI_BETA[\s\S]*HOBO_CI_GAMMA|HOBO_CI_GAMMA[\s\S]*HOBO_CI_BETA/u,
		);
	});

	it("keeps a real conflict in a catalog source a conflict", () => {
		const repo = repository(true);
		ok(repo, ["checkout", "--quiet", "-b", "side"]);
		put(
			repo,
			"packages/internal/ci/core/src/a.ts",
			codeSource("HOBO_CI_ALPHA", "Alpha broke."),
		);
		put(
			repo,
			CATALOG_PATH,
			catalogOf(
				new Map([
					[
						"packages/internal/ci/core/src/a.ts",
						codeSource("HOBO_CI_ALPHA", "Alpha broke."),
					],
				]),
			),
		);
		commitAll(repo, "side");
		ok(repo, ["checkout", "--quiet", "main"]);
		put(
			repo,
			"packages/internal/ci/core/src/a.ts",
			codeSource("HOBO_CI_ALPHA", "Alpha stopped."),
		);
		put(
			repo,
			CATALOG_PATH,
			catalogOf(
				new Map([
					[
						"packages/internal/ci/core/src/a.ts",
						codeSource("HOBO_CI_ALPHA", "Alpha stopped."),
					],
				]),
			),
		);
		commitAll(repo, "main");
		const merged = git(repo, ["merge", "--no-edit", "side"]);
		assert.notEqual(merged.status, 0);
		const conflicted = ok(repo, ["diff", "--name-only", "--diff-filter=U"]);
		assert.deepEqual(conflicted.split("\n").sort(), [
			CATALOG_PATH,
			"packages/internal/ci/core/src/a.ts",
		]);
		assert.match(merged.stderr + merged.stdout, /merge-driver\.mts refresh/u);
	});
});
