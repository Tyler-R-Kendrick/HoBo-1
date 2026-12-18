import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	globSync,
	mkdtempSync,
	readFileSync,
	rmSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, relative } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { z } from "zod";
import { isMutationRun } from "../lib/package-suite.mts";

const root = fileURLToPath(new URL("../..", import.meta.url));
const vitest = join(root, "node_modules/vitest/vitest.mjs");
const scratch = mkdtempSync(join(tmpdir(), "hobo-skill-package-suite-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

const GATE = /leavePackageSuiteToWorkspaceTests\(([^)]*)\)/u;
const QUOTED_NAME = /["']([A-Z][A-Z0-9_]*)["']/gu;
const ENV_READ = /process\.env\.([A-Z][A-Z0-9_]*)/gu;
const PACKAGE_ROOT =
	/path\.(?:resolve|join)\(\s*(?:repoRoot,\s*)?["']((?:packages|apps|tools)\/[^"']+)["']\s*\)/gu;
const TEST_FILE = /["']([\w./-]+\.test\.ts)["']/gu;
const SKILL_CONFIG = /["'](\.\.\/models\/[\w.-]+\.mts)["']/gu;
const PLAIN_VITEST = /^vitest run(?: [^;&|`$<>]*)?$/u;

type Runner = Readonly<{
	file: string;
	source: string;
	overrides: readonly string[];
	reads: readonly string[];
	roots: readonly string[];
	tests: readonly string[];
}>;

const captures = (text: string, pattern: RegExp): string[] => [
	...new Set([...text.matchAll(pattern)].map(([, value = ""]) => value)),
];

function gatedRunners(): Runner[] {
	return globSync(".agents/skills/*/tests/*.mts", { cwd: root })
		.sort()
		.flatMap((file) => {
			const source = readFileSync(join(root, file), "utf8");
			const gate = GATE.exec(source);
			if (gate === null) return [];
			const configReads = captures(source, SKILL_CONFIG).flatMap((config) =>
				captures(
					readFileSync(join(root, dirname(file), config), "utf8"),
					ENV_READ,
				).filter((name) => name.endsWith("_ROOT")),
			);
			return [
				{
					file,
					source,
					overrides: captures(gate[1] ?? "", QUOTED_NAME),
					reads: [...new Set([...captures(source, ENV_READ), ...configReads])],
					roots: captures(source, PACKAGE_ROOT),
					tests: captures(source, TEST_FILE),
				},
			];
		});
}

const manifestSchema = z.object({ scripts: z.object({ test: z.string() }) });
const suites = new Map<string, ReadonlySet<string>>();

function packageSuite(dir: string): ReadonlySet<string> {
	const known = suites.get(dir);
	if (known !== undefined) return known;
	const script = manifestSchema.parse(
		JSON.parse(readFileSync(join(root, dir, "package.json"), "utf8")),
	).scripts.test;
	const command = script
		.split("&&")
		.map((part) => part.trim())
		.find((part) => PLAIN_VITEST.test(part));
	assert.ok(command, `${dir} test script does not run vitest: ${script}`);
	const report = join(scratch, `${suites.size}.json`);
	const result = spawnSync(
		process.execPath,
		[
			vitest,
			"list",
			...command.split(/\s+/u).slice(2),
			"--filesOnly",
			`--json=${report}`,
		],
		{
			cwd: join(root, dir),
			encoding: "utf8",
			env: Object.fromEntries(
				Object.entries(process.env).filter(
					([name]) => !name.startsWith("VITEST"),
				),
			),
		},
	);
	assert.equal(result.status, 0, `${dir}: ${result.stderr}`);
	const listed: { file: string }[] = JSON.parse(readFileSync(report, "utf8"));
	const files = new Set(
		listed.map(({ file }) => relative(join(root, dir), file)),
	);
	suites.set(dir, files);
	return files;
}

const runners = gatedRunners();

describe("skill runners that leave package tests to workspace-tests", () => {
	it("finds gated runners", () => {
		assert.ok(runners.length > 0);
	});

	it("treats any set override as a mutation run", () => {
		const name = "HOBO_SKILL_PACKAGE_SUITE_PROBE_ROOT";
		assert.equal(isMutationRun([name]), false);
		process.env[name] = "";
		try {
			assert.equal(isMutationRun(["UNSET_PROBE_ROOT", name]), true);
		} finally {
			delete process.env[name];
		}
	});

	it("exits before running anything when no override is set", () => {
		const [runner] = runners;
		assert.ok(runner);
		const env = { ...process.env };
		for (const name of runner.overrides) delete env[name];
		const result = spawnSync(
			process.execPath,
			[
				"--import",
				fileURLToPath(new URL("../lib/ts-loader.mts", import.meta.url)),
				runner.file,
			],
			{ cwd: root, encoding: "utf8", env },
		);
		assert.equal(result.status, 0, result.stderr);
		assert.match(result.stdout, /Package tests run in workspace-tests/u);
		assert.doesNotMatch(result.stdout, /Test Files/u);
	});

	for (const runner of runners)
		it(`${runner.file} re-runs only files its packages' test tasks run`, () => {
			assert.ok(runner.overrides.length > 0, "the gate names no override");
			assert.deepEqual(
				[...runner.overrides].sort(),
				[...runner.reads].sort(),
				"the gate must name every override the runner and its config read",
			);
			assert.ok(
				runner.source.indexOf("leavePackageSuiteToWorkspaceTests(") <
					runner.source.indexOf("spawnSync("),
				"the gate must come before any spawned work",
			);
			assert.ok(runner.roots.length > 0, "no default package root");
			assert.ok(runner.tests.length > 0, "no package test file");
			for (const test of runner.tests) {
				const homes = runner.roots.filter((dir) =>
					existsSync(join(root, dir, test)),
				);
				assert.ok(homes.length > 0, `${test} is in none of ${runner.roots}`);
				for (const dir of homes)
					assert.ok(
						packageSuite(dir).has(test),
						`${dir}'s test task does not run ${test}`,
					);
			}
		});
});
