import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { mergeScopedStagedChanges } from "../dev/run-changed-tests.mts";

const scratch: string[] = [];
after(() => {
	for (const dir of scratch) rmSync(dir, { recursive: true, force: true });
});

const inherited = new Set([
	"GIT_DIR",
	"GIT_WORK_TREE",
	"GIT_INDEX_FILE",
	"GIT_COMMON_DIR",
]);
const gitEnv = {
	...Object.fromEntries(
		Object.entries(process.env).filter(([name]) => !inherited.has(name)),
	),
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_AUTHOR_NAME: "merge-scope-test",
	GIT_AUTHOR_EMAIL: "merge-scope-test@example.invalid",
	GIT_COMMITTER_NAME: "merge-scope-test",
	GIT_COMMITTER_EMAIL: "merge-scope-test@example.invalid",
};

function git(cwd: string, args: readonly string[], allowFail = false): string {
	const result = spawnSync("git", args, {
		cwd,
		encoding: "utf8",
		env: gitEnv,
	});
	if (!allowFail) {
		assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
	}
	return result.stdout.trim();
}

function writeRepoFile(repo: string, rel: string, content: string): void {
	const full = join(repo, rel);
	mkdirSync(dirname(full), { recursive: true });
	writeFileSync(full, content, "utf8");
}

function mergingRepo(): string {
	const repo = mkdtempSync(join(tmpdir(), "hobo-changed-merge-"));
	scratch.push(repo);
	git(repo, ["init", "--quiet", "--initial-branch=main"]);
	writeRepoFile(repo, "mise.toml", "legacy = true\n");
	writeRepoFile(repo, "packages/shared/config.ts", "export const v = 0;\n");
	git(repo, ["add", "."]);
	git(repo, ["commit", "--quiet", "--no-verify", "-m", "base"]);

	git(repo, ["checkout", "--quiet", "-b", "feature"]);
	writeRepoFile(repo, "packages/shared/config.ts", "export const v = 1;\n");
	git(repo, ["add", "."]);
	git(repo, ["commit", "--quiet", "--no-verify", "-m", "feature work"]);

	git(repo, ["checkout", "--quiet", "main"]);
	writeRepoFile(repo, "mise.toml", "current = true\n");
	writeRepoFile(repo, "packages/shared/config.ts", "export const v = 2;\n");
	writeRepoFile(repo, "packages/unrelated/main.ts", "export const u = 1;\n");
	git(repo, ["add", "."]);
	git(repo, ["commit", "--quiet", "--no-verify", "-m", "upstream main"]);

	git(repo, ["checkout", "--quiet", "feature"]);
	git(repo, ["merge", "--no-commit", "--no-ff", "main"], true);
	writeRepoFile(repo, "packages/shared/config.ts", "export const v = 3;\n");
	git(repo, ["add", "packages/shared/config.ts"]);
	return repo;
}

describe("merge-scoped staged test selection", () => {
	it("keeps conflict resolutions and drops upstream-only root inputs", () => {
		const repo = mergingRepo();
		const changes = mergeScopedStagedChanges(repo);
		assert.deepEqual(
			changes?.map((change) => change.path),
			["packages/shared/config.ts"],
		);
	});

	it("does not select every workspace from an upstream-only mise.toml", () => {
		const repo = mergingRepo();
		const script = fileURLToPath(
			new URL("../dev/run-changed-tests.mts", import.meta.url),
		);
		const loader = new URL("../lib/ts-loader.mts", import.meta.url).href;
		const result = spawnSync(
			process.execPath,
			["--import", loader, script, "--staged", "--explain", "--json"],
			{ cwd: repo, encoding: "utf8", env: gitEnv },
		);
		assert.equal(result.status, 0, result.stderr);
		const plan = JSON.parse(result.stdout) as { mode: string; reason?: string };
		assert.notEqual(plan.reason, "mise.toml is an input of every workspace");
		assert.notEqual(plan.mode, "all");
	});
});
