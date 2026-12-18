import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { expect } from "vitest";
import { nodeTestArguments } from "../scripts/lib/node-test-arguments.ts";
import { isNodeTestFile } from "../scripts/lib/unit-test-selection.ts";

const categoryGlobs = [
	"packages/internal/runtime/*/contracts/consumer/*test.ts",
	"packages/internal/runtime/*/contracts/provider/*test.ts",
];

function gitLsFiles(globs: string[]): string[] {
	const result = spawnSync("git", ["ls-files", ...globs], {
		encoding: "utf8",
	});
	assert.equal(result.status, 0, result.stderr);
	return result.stdout.split(/\r?\n/).filter(Boolean);
}

function nearestPackageDir(file: string): string {
	let dir = path.dirname(file);
	while (dir !== "." && !existsSync(path.join(dir, "package.json"))) {
		dir = path.dirname(dir);
	}
	assert.notEqual(dir, ".", `no package.json found above ${file}`);
	return dir;
}

test("node:test-style contract files stay covered by package node --test lanes", () => {
	const excluded = gitLsFiles(categoryGlobs).filter(isNodeTestFile);
	expect(excluded.length).toBeGreaterThan(0);

	for (const file of excluded) {
		const lane = file.includes("/consumer/")
			? "test:contract:consumer"
			: "test:contract:provider";
		const packageDir = nearestPackageDir(file);
		const manifest: { scripts?: { [name: string]: string } } = JSON.parse(
			readFileSync(path.join(packageDir, "package.json"), "utf8"),
		);
		const script = manifest.scripts?.[lane] ?? "";
		assert.ok(
			script.includes("--test"),
			`${file} imports node:test but ${packageDir} ${lane} is not a node --test lane: ${script}`,
		);
	}
});

test("run-tests.ts excludes node:test-style files from vitest lanes", () => {
	const source = readFileSync("scripts/dev/run-tests.ts", "utf8");
	expect(source).toContain("isNodeTestFile");
});

test("run-tests.ts preserves the canonical Vitest execution settings", () => {
	const source = readFileSync("scripts/dev/run-tests.ts", "utf8");
	expect(source).toContain("pathToFileURL");
	expect(source).toContain('"vitest.config.ts"');
	expect(source).toContain("...baseConfig.test");
	expect(source).toContain('pool: "forks"');
	expect(source).toContain("HOBO_TEST_MAX_WORKERS");
	expect(source).toContain("HOBO_RELEVANT_CHECK_CONCURRENCY");
	expect(source).toContain("Math.min(configuredMaxWorkers, memoryMaxWorkers)");
	expect(source).toContain("HOBO_TEST_MAX_WORKERS: String(maxWorkers)");
	expect(source).toContain("maxWorkers:");
	expect(source).toContain("rootNodeTestFiles");
	assert.deepEqual(nodeTestArguments(["example.test.ts"], 2), [
		"--import",
		path.resolve("scripts/lib/ts-loader.mts"),
		"--test",
		"--test-concurrency=2",
		"example.test.ts",
	]);
});
