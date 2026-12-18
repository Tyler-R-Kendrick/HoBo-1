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
import { dirname, join, resolve } from "node:path";
import { afterEach, beforeEach, describe, it } from "node:test";

const workflow = readFileSync(
	"scripts/test/fixtures/legacy-hobo-fabric.yml",
	"utf8",
);
const lanes = resolve("scripts/ci/lanes");
const NOT_NEEDED = 78;

function job(name: string): string {
	const lines = workflow.split("\n");
	const start = lines.indexOf(`  ${name}:`);
	assert.ok(start >= 0, `missing job ${name}`);
	const rest = lines.slice(start + 1);
	const end = rest.findIndex((line) => /^ {2}[A-Za-z0-9_-]+:$/u.test(line));
	return rest.slice(0, end < 0 ? rest.length : end).join("\n");
}

function shellForStep(block: string, name: string): string {
	const start = block.indexOf(`      - name: ${name}\n`);
	assert.ok(start >= 0, `missing step ${name}`);
	const match = block
		.slice(start)
		.match(/\n {8}run: \|\n((?: {10}[^\n]*\n?)+)/u);
	assert.ok(match?.[1] !== undefined, `missing shell for ${name}`);
	return match[1].replace(/^ {10}/gmu, "");
}

const laneBase = shellForStep(
	job("route"),
	"Resolve the base the lanes compare with",
);

describe("a PR's own changes, against the base its merge commit was made on", () => {
	let repo: string;
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
	const commit = (path: string, text: string) => {
		mkdirSync(join(repo, dirname(path)), { recursive: true });
		writeFileSync(join(repo, path), text);
		git("add", "--all");
		git("commit", "-q", "-m", path);
		return git("rev-parse", "HEAD");
	};
	const mergeRef = (path: string) => {
		const eventBase = commit("README.md", "base\n");
		git("checkout", "-q", "-b", "pr");
		const prHead = commit(path, "the pull request's change\n");
		git("checkout", "-q", "main");
		const mainTip = commit("scripts/lib/deps-key.mts", "main's later change\n");
		git("merge", "-q", "--no-ff", "--no-edit", "pr");
		return { eventBase, mainTip, prHead };
	};
	const bash = (script: string, env: Record<string, string>) =>
		spawnSync("bash", ["-c", script], {
			cwd: repo,
			encoding: "utf8",
			env: {
				...process.env,
				GITHUB_EVENT_NAME: "pull_request",
				EVENT_NAME: "pull_request",
				CI_BASE: "",
				...env,
			},
		});
	const routeBase = (env: Record<string, string>) => {
		const output = join(repo, ".output");
		const result = bash(laneBase, { ...env, GITHUB_OUTPUT: output });
		assert.equal(result.status, 0, result.stderr);
		return readFileSync(output, "utf8");
	};
	const lanePrBase = (env: Record<string, string>) => {
		const result = bash(`source "${lanes}/lib/bases.sh"; lane_pr_base`, env);
		assert.equal(result.status, 0, result.stderr);
		return result.stdout;
	};
	const depsImageScope = (base: string) =>
		bash(`bash "${lanes}/ci-deps-image.scope.sh"`, { CI_BASE: base }).status;
	const baseOf = (output: string) => output.replace(/^base=|\n$/gu, "");

	beforeEach(() => {
		repo = mkdtempSync(join(tmpdir(), "hobo-pr-diff-base-"));
		git("init", "-q", "-b", "main");
		git("config", "user.email", "ci@example.invalid");
		git("config", "user.name", "ci");
	});
	afterEach(() => rmSync(repo, { recursive: true, force: true }));

	it("does not build the deps image for a PR that left its inputs alone", () => {
		const { eventBase, prHead } = mergeRef(
			"packages/internal/ci/agent/src/agent.ts",
		);
		const base = baseOf(
			routeBase({ PR_BASE_SHA: eventBase, PR_HEAD_SHA: prHead }),
		);
		assert.equal(depsImageScope(base), NOT_NEEDED);
		assert.equal(depsImageScope(eventBase), 0);
	});

	it("builds it for a PR that changed one", () => {
		const { eventBase, prHead } = mergeRef("scripts/ci/deps-layer.mts");
		const base = baseOf(
			routeBase({ PR_BASE_SHA: eventBase, PR_HEAD_SHA: prHead }),
		);
		assert.equal(depsImageScope(base), 0);
	});

	it("bases the affected set on the merge commit's first parent", () => {
		const { eventBase, mainTip, prHead } = mergeRef(
			"packages/internal/ci/agent/src/agent.ts",
		);
		const env = { PR_BASE_SHA: eventBase, PR_HEAD_SHA: prHead };
		assert.equal(routeBase(env), `base=${mainTip}\n`);
		assert.equal(lanePrBase(env), `${mainTip}\n`);
		assert.equal(lanePrBase({ ...env, CI_BASE: mainTip }), `${mainTip}\n`);
	});

	it("falls back to the event's base for any other merge commit at HEAD", () => {
		const { eventBase, prHead } = mergeRef(
			"packages/internal/ci/agent/src/agent.ts",
		);
		git("checkout", "-q", "pr");
		git("merge", "-q", "--no-ff", "--no-edit", "main");
		const env = { PR_BASE_SHA: eventBase, PR_HEAD_SHA: prHead };
		assert.equal(routeBase(env), `base=${eventBase}\n`);
		assert.equal(lanePrBase(env), `${eventBase}\n`);
	});
});
