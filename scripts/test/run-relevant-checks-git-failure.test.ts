import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { GIT_LOCATION_VARIABLES } from "../ci/local-attest.mts";

for (const name of GIT_LOCATION_VARIABLES) delete process.env[name];

const root = join(dirname(fileURLToPath(import.meta.url)), "../..");
const runner = join(root, "scripts/dev/run-relevant-checks.ts");

const scratch: string[] = [];
after(() => {
	for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

function emptyDir(): string {
	const dir = mkdtempSync(join(tmpdir(), "hobo-agent-check-"));
	scratch.push(dir);
	return dir;
}

function emptyRepo(): string {
	const dir = emptyDir();
	const init = spawnSync("git", ["init", "--quiet"], { cwd: dir });
	assert.equal(init.status, 0, String(init.stderr));
	return dir;
}

function git(cwd: string, args: string[]) {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		env: {
			...process.env,
			GIT_CONFIG_GLOBAL: "/dev/null",
			GIT_CONFIG_NOSYSTEM: "1",
			GIT_AUTHOR_NAME: "fixture",
			GIT_AUTHOR_EMAIL: "fixture@example.invalid",
			GIT_COMMITTER_NAME: "fixture",
			GIT_COMMITTER_EMAIL: "fixture@example.invalid",
		},
	});
	assert.equal(result.status, 0, result.stderr);
}

function repoWithCommits(count: number): string {
	const dir = emptyRepo();
	for (let index = 0; index < count; index += 1) {
		writeFileSync(join(dir, `file-${index}.txt`), `${index}\n`);
		git(dir, ["add", "."]);
		git(dir, ["commit", "--quiet", "--no-verify", "-m", `commit ${index}`]);
	}
	return dir;
}

function runChecks(cwd: string, ...flags: string[]) {
	return spawnSync(process.execPath, [runner, ...flags], {
		cwd,
		encoding: "utf8",
	});
}

describe("agent:check when git cannot list the changed files", () => {
	it("fails, naming the base, when the base does not resolve", () => {
		const result = runChecks(emptyRepo(), "--base=origin/no-such-branch");
		assert.equal(result.status, 2, result.stdout + result.stderr);
		assert.match(
			result.stderr,
			/could not diff against origin\/no-such-branch/u,
		);
		assert.doesNotMatch(result.stdout, /^ok /mu);
	});

	it("fails outside a git work tree", () => {
		const result = runChecks(emptyDir(), "--staged");
		assert.equal(result.status, 2, result.stdout + result.stderr);
		assert.match(result.stderr, /could not list the staged files/u);
	});

	it("names deepening, not fetching, for HEAD~1 in a depth-1 clone", () => {
		const source = repoWithCommits(2);
		const clone = join(emptyDir(), "clone");
		git(source, ["clone", "--quiet", "--depth=1", `file://${source}`, clone]);
		const result = runChecks(clone);
		assert.equal(result.status, 2, result.stdout + result.stderr);
		assert.match(result.stderr, /git fetch --deepen=1/u);
		assert.doesNotMatch(result.stderr, /git fetch origin main/u);
	});

	it("refuses a --base that is not a commit in staged mode, before choosing", () => {
		const repo = repoWithCommits(1);
		writeFileSync(join(repo, "staged.txt"), "staged\n");
		git(repo, ["add", "staged.txt"]);
		const result = runChecks(repo, "--staged", "--explain", "--base=main\\");
		assert.equal(result.status, 2, result.stdout + result.stderr);
		assert.match(result.stderr, /--base=main\\ is not a commit/u);
		assert.doesNotMatch(result.stdout, /Changed files/u);
	});

	it("still reports an empty but readable diff as nothing to check", () => {
		const result = runChecks(emptyRepo(), "--staged");
		assert.equal(result.status, 0, result.stdout + result.stderr);
		assert.match(result.stdout, /nothing to validate for this scope/u);
	});
});
