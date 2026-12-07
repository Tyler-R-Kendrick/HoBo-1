import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	appendFileSync,
	existsSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, describe, it } from "node:test";

import {
	type LintEngine,
	runEngine,
	workingTreeContentIds,
} from "../lib/lint-cache.mts";

const scratch: string[] = [];
after(() => {
	for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

const fixtureEnv = {
	...process.env,
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_AUTHOR_NAME: "fixture",
	GIT_AUTHOR_EMAIL: "fixture@example.invalid",
	GIT_COMMITTER_NAME: "fixture",
	GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};

function git(cwd: string, args: string[]) {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		env: fixtureEnv,
	});
	assert.equal(result.status, 0, result.stderr);
}

const FAKE_LINTER = `
const fs = require("node:fs");
const files = process.argv.slice(2);
fs.appendFileSync("calls.log", files.join(",") + "\\n");
if (fs.readFileSync("linter.config", "utf8").includes("crash")) process.exit(3);
const needle = fs.readFileSync("linter.config", "utf8").trim();
let problems = 0;
for (const file of files) {
	if (fs.readFileSync(file, "utf8").includes(needle)) {
		problems += 1;
		console.log(file + ":1:1: contains " + needle);
	}
}
if (problems > 0) { console.log(problems + " problems"); process.exit(1); }
`;

function repo(): string {
	const dir = mkdtempSync(join(tmpdir(), "hobo-lint-cache-"));
	scratch.push(dir);
	git(dir, ["init", "--quiet"]);
	writeFileSync(join(dir, "fake-linter.cjs"), FAKE_LINTER);
	writeFileSync(join(dir, "linter.config"), "BAD\n");
	writeFileSync(join(dir, ".gitignore"), "calls.log\ncache/\n");
	writeFileSync(join(dir, "a.ts"), "export const a = 1;\n");
	writeFileSync(join(dir, "b.ts"), "export const b = 'BAD';\n");
	writeFileSync(join(dir, "c.ts"), "export const c = 3;\n");
	git(dir, ["add", "."]);
	git(dir, ["commit", "--quiet", "--no-verify", "-m", "base"]);
	return dir;
}

function engine(): LintEngine {
	return {
		name: "fake",
		fingerprintFiles: ["linter.config", "fake-linter.cjs"],
		selects: (file) => file.endsWith(".ts"),
		bypassCache: false,
		shards: 2,
		command: (files) => [process.execPath, "fake-linter.cjs", ...files],
		findingsByFile: (output) => {
			const findings = new Map<string, string>();
			for (const line of output.split("\n")) {
				const file = /^(.+?):\d+:\d+: /u.exec(line)?.[1];
				if (file !== undefined) findings.set(file, `${line}\n`);
			}
			return findings;
		},
		completed: (status, output) =>
			status === 0 || (status === 1 && /^\d+ problems$/mu.test(output)),
	};
}

async function lint(root: string) {
	const contentIds = await workingTreeContentIds(root);
	return runEngine(engine(), {
		root,
		candidates: [...contentIds.keys()].sort(),
		contentIds,
		cacheDir: join(root, "cache"),
		prune: true,
	});
}

function linted(root: string): string[] {
	const log = join(root, "calls.log");
	if (!existsSync(log)) return [];
	const files = readFileSync(log, "utf8").split(/[\n,]/u).filter(Boolean);
	rmSync(log);
	return files.sort();
}

describe("cached lint engine", () => {
	it("lints every file once, then replays results without running the linter", async () => {
		const root = repo();
		const cold = await lint(root);
		assert.deepEqual(linted(root), ["a.ts", "b.ts", "c.ts"]);
		assert.equal(cold.failed, true);
		assert.deepEqual(cold.flagged, ["b.ts"]);

		const warm = await lint(root);
		assert.deepEqual(linted(root), []);
		assert.equal(warm.linted, 0);
		assert.equal(warm.failed, true);
		assert.deepEqual(warm.flagged, ["b.ts"]);
		assert.match(warm.output, /^b\.ts:1:1: contains BAD$/mu);
	});

	it("re-lints only edited, staged and untracked files", async () => {
		const root = repo();
		await lint(root);
		linted(root);
		appendFileSync(join(root, "a.ts"), "export const bad = 'BAD';\n");
		writeFileSync(join(root, "c.ts"), "export const c = 4;\n");
		git(root, ["add", "c.ts"]);
		writeFileSync(join(root, "d.ts"), "export const d = 1;\n");
		const run = await lint(root);
		assert.deepEqual(linted(root), ["a.ts", "c.ts", "d.ts"]);
		assert.deepEqual(run.flagged, ["a.ts", "b.ts"]);
	});

	it("re-lints everything when a fingerprinted config file changes", async () => {
		const root = repo();
		await lint(root);
		linted(root);
		writeFileSync(join(root, "linter.config"), "const\n");
		const run = await lint(root);
		assert.deepEqual(linted(root), ["a.ts", "b.ts", "c.ts"]);
		assert.deepEqual(run.flagged, ["a.ts", "b.ts", "c.ts"]);
	});

	it("caches nothing from a linter run that did not complete", async () => {
		const root = repo();
		writeFileSync(join(root, "linter.config"), "crash\n");
		const crashed = await lint(root);
		assert.equal(crashed.failed, true);
		assert.match(crashed.unexplained, /exit status 3/u);
		linted(root);
		const again = await lint(root);
		assert.equal(again.failed, true);
		assert.deepEqual(linted(root), ["a.ts", "b.ts", "c.ts"]);
	});

	it("forgets deleted files", async () => {
		const root = repo();
		await lint(root);
		rmSync(join(root, "b.ts"));
		const run = await lint(root);
		assert.equal(run.failed, false);
		assert.equal(run.selected, 2);
	});
});
