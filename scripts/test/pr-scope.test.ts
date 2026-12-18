import assert from "node:assert/strict";
import { execFileSync, spawnSync } from "node:child_process";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { after, describe, it } from "node:test";

import { checkPrScope } from "../checks/pr-scope.mts";
import { GIT_LOCATION_VARIABLES } from "../ci/local-attest.mts";

for (const name of GIT_LOCATION_VARIABLES) delete process.env[name];

const root = join(import.meta.dirname, "../..");
const env = {
	PATH: process.env.PATH,
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_AUTHOR_NAME: "fixture",
	GIT_AUTHOR_EMAIL: "fixture@example.invalid",
	GIT_COMMITTER_NAME: "fixture",
	GIT_COMMITTER_EMAIL: "fixture@example.invalid",
};
const scratch = mkdtempSync(join(tmpdir(), "hobo-pr-scope-"));
after(() => rmSync(scratch, { recursive: true, force: true }));

function fixture() {
	const cwd = mkdtempSync(join(scratch, "repo-"));
	function git(...args: string[]) {
		execFileSync("git", args, { cwd, env, stdio: "pipe" });
	}
	function write(path: string, text = "change") {
		mkdirSync(dirname(join(cwd, path)), { recursive: true });
		writeFileSync(join(cwd, path), text);
	}
	function check(
		event: string,
		extra: Readonly<Record<string, string>>,
		...args: string[]
	) {
		return spawnSync(
			process.execPath,
			[join(root, "scripts/dev/run-relevant-checks.ts"), ...args],
			{
				cwd,
				env: { ...env, ...extra, GITHUB_EVENT_NAME: event },
				encoding: "utf8",
			},
		);
	}
	git("init", "-q", "-b", "main");
	write(
		"pnpm-workspace.yaml",
		readFileSync(join(root, "pnpm-workspace.yaml"), "utf8"),
	);
	for (const dir of ["packages/core", "apps/cli", "apps/site", first, second]) {
		write(`${dir}/package.json`, "{}");
		write(`${dir}/src/file.ts`, "initial");
	}
	git("add", ".");
	git("commit", "-qm", "base");
	git("switch", "-qc", "layer");
	function sha(ref: string) {
		return execFileSync("git", ["rev-parse", ref], {
			cwd,
			env,
			encoding: "utf8",
		}).trim();
	}
	return { cwd, git, write, check, sha };
}

const first = "packages/internal/providers/cloud/first";
const second = "packages/internal/providers/cloud/second";

describe("lint:pr-scope", () => {
	it("counts moves across nested siblings and ignores shared files and unstaged work", () => {
		const { cwd, git, write } = fixture();
		write("docs/guide.md");
		write("pnpm-lock.yaml");
		write(`${first}/fixtures/app/package.json`, "{}");
		write(`${first}/test/a.ts`);
		git("add", ".");
		write("apps/site/src/file.ts");
		assert.equal(checkPrScope(true, "main", cwd), undefined);
		git("mv", `${first}/src/file.ts`, `${second}/src/moved file.ts`);
		assert.match(
			checkPrScope(true, undefined, cwd) ?? "",
			/2 workspace packages/u,
		);
	});

	it("counts removed and new workspaces when the workspace list changes", () => {
		const { cwd, git, write } = fixture();
		git("rm", "-qr", "apps/site");
		write("pnpm-workspace.yaml", 'packages:\n  - "new/*"\n');
		write("new/client/package.json", "{}");
		git("add", ".");
		write("pnpm-workspace.yaml", "packages:\n  - apps/*\n");
		const result = checkPrScope(true, "main", cwd);
		assert.ok(result?.includes("apps/site") && result.includes("new/client"));
	});

	it("counts earlier commits only above the layer base", () => {
		const { cwd, git, write } = fixture();
		write(`${first}/src/file.ts`);
		git("commit", "-qam", "foundation");
		git("branch", "foundation");
		write("apps/cli/src/file.ts");
		git("add", ".");
		assert.match(checkPrScope(true, "main", cwd) ?? "", /PR changes/u);
		assert.equal(checkPrScope(true, "foundation", cwd), undefined);
		git("commit", "-qm", "consumer");
		assert.match(checkPrScope(false, "main", cwd) ?? "", /PR changes/u);
		assert.equal(checkPrScope(false, "foundation", cwd), undefined);
		assert.throws(() => checkPrScope(false, "missing", cwd));
	});

	it("excludes incoming changes when merging the base into a pushed layer", () => {
		const { cwd, git, write } = fixture();
		write("packages/core/src/file.ts");
		git("commit", "-qam", "layer");
		git("switch", "-q", "main");
		write("apps/site/src/file.ts");
		write("apps/cli/src/file.ts");
		git("commit", "-qam", "trunk");
		git("switch", "-q", "layer");
		git("merge", "--no-commit", "main");
		assert.equal(checkPrScope(true, "main", cwd), undefined);
		write(`${first}/src/file.ts`);
		git("add", ".");
		assert.match(checkPrScope(true, "main", cwd) ?? "", /PR changes/u);
	});

	it("keeps a retargeted layer isolated after the parent is squash-merged", () => {
		const { cwd, git, write } = fixture();
		write("packages/core/src/file.ts");
		git("commit", "-qam", "contract");
		git("branch", "contract");
		write("apps/cli/src/file.ts");
		git("commit", "-qam", "consumer");
		git("switch", "-q", "main");
		git("merge", "--squash", "contract");
		git("commit", "-qm", "squash");
		git("switch", "-q", "layer");
		git("merge", "--no-commit", "main");
		assert.equal(checkPrScope(true, "main", cwd), undefined);
		git("commit", "-qm", "update base");
		assert.equal(checkPrScope(false, "main", cwd), undefined);
	});

	it("accepts a stack folded top-down when each layer changes one package", () => {
		const { cwd, git, write } = fixture();
		write("packages/core/src/file.ts");
		git("commit", "-qam", "contract");
		git("switch", "-qc", "upper");
		write("apps/cli/src/file.ts");
		git("commit", "-qam", "consumer");
		git("switch", "-q", "layer");
		write("packages/core/src/other.ts");
		git("add", ".");
		git("commit", "-qm", "contract fix");
		git("switch", "-q", "upper");
		git("merge", "-q", "--no-edit", "layer");
		git("switch", "-q", "layer");
		git("merge", "-q", "--no-ff", "--no-edit", "upper");
		assert.equal(checkPrScope(false, "main", cwd), undefined);
	});

	it("accepts three layers that stack:land merges top down with merge commits", () => {
		const { cwd, git, write } = fixture();
		write("packages/core/src/file.ts");
		git("commit", "-qam", "bottom");
		git("switch", "-qc", "middle");
		write("apps/cli/src/file.ts");
		git("commit", "-qam", "middle");
		git("switch", "-qc", "top");
		write("apps/site/src/file.ts");
		git("commit", "-qam", "top");
		git("switch", "-q", "middle");
		git("merge", "-q", "--no-ff", "--no-edit", "top");
		git("switch", "-q", "layer");
		git("merge", "-q", "--no-ff", "--no-edit", "middle");
		assert.equal(checkPrScope(false, "main", cwd), undefined);
	});

	it("still rejects the same stack when its layers were squashed into the bottom", () => {
		const { cwd, git, write } = fixture();
		write("packages/core/src/file.ts");
		git("commit", "-qam", "bottom");
		git("switch", "-qc", "middle");
		write("apps/cli/src/file.ts");
		git("commit", "-qam", "middle");
		git("switch", "-q", "layer");
		git("merge", "-q", "--squash", "middle");
		git("commit", "-qm", "squash");
		assert.match(
			checkPrScope(false, "main", cwd) ?? "",
			/changes span 2 workspace packages/u,
		);
	});

	it("rejects a folded layer that changes two packages", () => {
		const { cwd, git, write } = fixture();
		write("packages/core/src/file.ts");
		git("commit", "-qam", "contract");
		git("switch", "-qc", "upper");
		write("apps/cli/src/file.ts");
		write("apps/site/src/file.ts");
		git("commit", "-qam", "consumers");
		git("switch", "-q", "layer");
		git("merge", "-q", "--no-ff", "--no-edit", "upper");
		assert.match(
			checkPrScope(false, "main", cwd) ?? "",
			/Folded layer .* 2 workspace packages/u,
		);
	});

	it("counts changes made inside a fold merge against the lower layer", () => {
		const { cwd, git, write } = fixture();
		write("packages/core/src/file.ts");
		git("commit", "-qam", "contract");
		git("switch", "-qc", "upper");
		write("apps/cli/src/file.ts");
		git("commit", "-qam", "consumer");
		git("switch", "-q", "layer");
		git("merge", "-q", "--no-ff", "--no-commit", "upper");
		write("apps/site/src/file.ts");
		git("add", ".");
		git("commit", "-qm", "fold");
		assert.match(
			checkPrScope(false, "main", cwd) ?? "",
			/Folded layer .* 2 workspace packages/u,
		);
	});

	it("blocks deletions before the staged check can exit for an empty scope", () => {
		const { git, check } = fixture();
		git("rm", "-q", `${first}/src/file.ts`, `${second}/src/file.ts`);
		const result = check("", {}, "--staged", "--base=main");
		assert.equal(result.status, 1, result.stdout + result.stderr);
		assert.match(result.stderr, /lint:pr-scope/u);
		assert.ok(result.stderr.includes(first) && result.stderr.includes(second));
		assert.match(result.stderr, /gh stack/u);
	});

	it("checks a PR but permits unrelated PRs in the same merge group", () => {
		const { git, check } = fixture();
		git("rm", "-q", "apps/site/src/file.ts", "apps/cli/src/file.ts");
		git("commit", "-qm", "remove");
		const args = ["--base=main", "--promotion", "--external-workspace-tests"];
		const pr = check("pull_request", {}, ...args);
		assert.equal(pr.status, 1, pr.stdout + pr.stderr);
		assert.match(pr.stderr, /lint:pr-scope/u);
		assert.equal(check("merge_group", {}, ...args).status, 0);
	});

	it("checks a stack top's own layer against its parent, not the whole stack against main", () => {
		const { cwd, git, write, check } = fixture();
		const head = () =>
			execFileSync("git", ["rev-parse", "HEAD"], {
				cwd,
				env,
				encoding: "utf8",
			}).trim();
		const trunk = head();
		write("packages/core/src/file.ts");
		git("commit", "-qam", "foundation");
		const parent = head();
		write("apps/cli/src/file.ts");
		git("commit", "-qam", "consumer");
		const args = [
			`--base=${trunk}`,
			"--promotion",
			"--external-workspace-tests",
		];
		const stackTop = { PR_STACK_BASE: trunk, PR_BASE_SHA: parent };
		const top = check("pull_request", stackTop, ...args);
		assert.match(top.stdout, /ok {2}lint:pr-scope/u, top.stdout + top.stderr);
		const wholeStack = check("pull_request", {}, ...args);
		assert.equal(wholeStack.status, 1, wholeStack.stdout + wholeStack.stderr);
		assert.match(wholeStack.stderr, /fail {2}lint:pr-scope/u);
		write("apps/site/src/file.ts");
		git("commit", "-qam", "second package in the top layer");
		const wideTop = check("pull_request", stackTop, ...args);
		assert.equal(wideTop.status, 1, wideTop.stdout + wideTop.stderr);
		assert.match(wideTop.stderr, /fail {2}lint:pr-scope/u);
	});

	it("checks a stack top against its parent layer, not the whole stack", () => {
		const { git, check, sha } = fixture();
		git("rm", "-q", "apps/cli/src/file.ts");
		git("commit", "-qm", "foundation");
		const parent = sha("HEAD");
		git("rm", "-q", "apps/site/src/file.ts");
		git("commit", "-qm", "consumer");
		const args = [
			`--base=${sha("main")}`,
			"--promotion",
			"--external-workspace-tests",
		];
		const stack = { PR_STACK_BASE: sha("main"), PR_BASE_SHA: parent };
		assert.equal(check("pull_request", {}, ...args).status, 1);
		const top = check("pull_request", stack, ...args);
		assert.equal(top.status, 0, top.stdout + top.stderr);
		git("rm", "-q", "packages/core/src/file.ts");
		git("commit", "-qm", "wide");
		const wide = check("pull_request", stack, ...args);
		assert.equal(wide.status, 1, wide.stdout + wide.stderr);
		assert.match(wide.stderr, /lint:pr-scope/u);
	});
});
