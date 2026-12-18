import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

import { secretPolicyRefusal } from "../agent/secret-policy.mts";
import {
	bannedToolchainIn,
	broadTestSweepIn,
	broadTestSweepRefusal,
	gitLedger,
	OWNER_SUBMISSION_REFUSAL,
	PULL_REQUEST_LEDGER,
	type PullRequestRecord,
	type SessionContext,
	sessionPolicyRefusal,
	stopsOwnerSubmissionHolder,
	TOOLCHAIN_REFUSALS,
	workstreamOf,
} from "../agent/session-policy.mts";

const root = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const hook = join(root, "scripts/agent/secret-policy.mts");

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
const env = {
	...Object.fromEntries(
		Object.entries(process.env).filter(([name]) => !inherited.has(name)),
	),
	GIT_CONFIG_GLOBAL: "/dev/null",
	GIT_CONFIG_NOSYSTEM: "1",
	GIT_AUTHOR_NAME: "session-policy-test",
	GIT_AUTHOR_EMAIL: "session-policy-test@example.invalid",
	GIT_COMMITTER_NAME: "session-policy-test",
	GIT_COMMITTER_EMAIL: "session-policy-test@example.invalid",
};

function git(cwd: string, args: readonly string[]): string {
	const result = spawnSync("git", args, { cwd, encoding: "utf8", env });
	assert.equal(result.status, 0, `git ${args.join(" ")}: ${result.stderr}`);
	return result.stdout.trim();
}

function memoryContext(
	branch = "claude/kind-ritchie-pcw0jk-grounding",
): SessionContext & { records: PullRequestRecord[] } {
	const records: PullRequestRecord[] = [];
	return {
		records,
		currentBranch: () => branch,
		commitOf: () => undefined,
		ledger: {
			open: (workstream) =>
				records.filter((entry) => entry.workstream === workstream),
			record: (entry) => {
				records.push(entry);
			},
		},
	};
}

function bash(command: string, context: SessionContext) {
	return sessionPolicyRefusal("Bash", undefined, [command], () => context);
}

describe("refusing to stop the process that holds an owner submission", () => {
	it("refuses kill, pkill and killall aimed at HoBo's MCP server or owner page", () => {
		for (const command of [
			"pkill -f hobo-mcp",
			"pkill -f 'hobo mcp'",
			"pkill -9 -f apps/cli/src/bin/hobo-mcp.ts",
			"killall node",
			"pkill node",
			"sudo pkill -f node",
			"kill $(pgrep -f hobo-mcp)",
			"pgrep -f hobo-mcp | xargs kill -9",
			"git status && pkill -f mcp-owner-page",
			"kill -TERM $(pgrep -f 'node dist/bin/hobo.js mcp')",
			"taskkill /F /IM hobo-mcp.exe",
		]) {
			assert.ok(stopsOwnerSubmissionHolder(command), command);
			assert.equal(
				bash(command, memoryContext()),
				OWNER_SUBMISSION_REFUSAL,
				command,
			);
		}
	});

	it("allows reading about those processes and stopping unrelated ones", () => {
		for (const command of [
			"pgrep -fl hobo-mcp",
			"ps aux | grep hobo-mcp",
			"rg pkill apps/cli/src/bin/hobo-mcp.ts",
			"cat hobo-mcp.log; kill 4242",
			"pkill -f vitest",
			"kill %1",
			"git log --grep 'pkill hobo-mcp'",
		])
			assert.equal(stopsOwnerSubmissionHolder(command), false, command);
	});

	it("tells the agent to let the form finish", () => {
		assert.match(OWNER_SUBMISSION_REFUSAL, /Let the form finish/u);
		assert.match(OWNER_SUBMISSION_REFUSAL, /hobo-setup skill/u);
	});
});

describe("recording pull requests without a session limit", () => {
	it("names a session by its branch without the last suffix", () => {
		assert.equal(
			workstreamOf("claude/kind-ritchie-pcw0jk-grounding"),
			"claude/kind-ritchie-pcw0jk",
		);
		assert.equal(
			workstreamOf("Hobo-Labs:claude/kind-ritchie-pcw0jk-ci"),
			"claude/kind-ritchie-pcw0jk",
		);
		assert.equal(workstreamOf("main"), "main");
	});

	it("records every MCP pull request in a multi-layer stack", () => {
		const context = memoryContext();
		const heads = ["grounding", "ci", "docs", "hooks"].map(
			(suffix) => `claude/kind-ritchie-pcw0jk-${suffix}`,
		);
		const answers = heads.map((head) =>
			sessionPolicyRefusal(
				"mcp__github__create_pull_request",
				head,
				[],
				() => context,
			),
		);
		assert.deepEqual(
			answers,
			heads.map(() => undefined),
		);
		assert.deepEqual(
			context.records.map((record) => record.head),
			heads,
		);
	});

	it("allows gh pr create and gh api pulls POST beyond three layers", () => {
		const context = memoryContext("claude/kind-ritchie-pcw0jk-fourth");
		for (const suffix of ["a", "b", "c"])
			context.records.push({
				head: `claude/kind-ritchie-pcw0jk-${suffix}`,
				workstream: "claude/kind-ritchie-pcw0jk",
			});
		for (const command of [
			"gh pr create --title t --body b",
			"gh pr create --head claude/kind-ritchie-pcw0jk-fifth --fill",
			"gh api repos/o/r/pulls -X POST -f head=claude/kind-ritchie-pcw0jk-sixth -f base=main",
			"gh api repos/o/r/pulls -f title=t -f head=claude/kind-ritchie-pcw0jk-seventh -f base=main",
			"gh api --method POST /repos/o/r/pulls --field=head=claude/kind-ritchie-pcw0jk-eighth",
		])
			assert.equal(bash(command, context), undefined, command);
		assert.equal(context.records.length, 8);
	});

	it("allows reading pull requests, other sessions, and the same head again", () => {
		const context = memoryContext();
		for (const suffix of ["a", "b", "c"])
			context.records.push({
				head: `claude/kind-ritchie-pcw0jk-${suffix}`,
				workstream: "claude/kind-ritchie-pcw0jk",
			});
		for (const command of [
			"gh pr list --state open",
			"gh api repos/o/r/pulls",
			"gh api repos/o/r/pulls/12 -X PATCH -f title=t",
			"gh pr create --head claude/other-session-x9-ci --fill",
			"gh pr create --head claude/kind-ritchie-pcw0jk-a --fill",
		])
			assert.equal(bash(command, context), undefined, command);
	});

	it("speaks through the repository's pre-tool hook", () => {
		const repo = mkdtempSync(join(tmpdir(), "hobo-session-policy-"));
		scratch.push(repo);
		git(repo, ["init", "--quiet", "--initial-branch=main"]);
		for (const suffix of ["a", "b", "c", "d", "e"]) {
			const result = spawnSync(
				process.execPath,
				["--experimental-strip-types", hook, "--format=claude"],
				{
					cwd: repo,
					env,
					encoding: "utf8",
					input: JSON.stringify({
						tool_name: "mcp__github__create_pull_request",
						tool_input: { head: `claude/session-k2-${suffix}`, base: "main" },
						cwd: repo,
					}),
				},
			);
			assert.equal(result.status, 0, result.stderr);
		}
		const kill = spawnSync(
			process.execPath,
			["--experimental-strip-types", hook, "--format=claude"],
			{
				cwd: repo,
				env,
				encoding: "utf8",
				input: JSON.stringify({
					tool_name: "Bash",
					tool_input: { command: "pkill -f hobo-mcp" },
				}),
			},
		);
		assert.equal(kill.status, 2);
		assert.match(kill.stderr, /Let the form finish/u);
		assert.equal(
			secretPolicyRefusal({
				tool_name: "Bash",
				tool_input: { command: "git status" },
			}),
			undefined,
		);
	});
});

describe("the offline pull request ledger", () => {
	it("keeps entries in the shared git directory and clears one once its head lands on origin/main", () => {
		const repo = mkdtempSync(join(tmpdir(), "hobo-session-ledger-"));
		scratch.push(repo);
		git(repo, ["init", "--quiet", "--initial-branch=main"]);
		git(repo, [
			"commit",
			"--quiet",
			"--allow-empty",
			"--no-verify",
			"-m",
			"root",
		]);
		git(repo, ["checkout", "--quiet", "-b", "claude/s-k2-a"]);
		git(repo, ["commit", "--quiet", "--allow-empty", "--no-verify", "-m", "a"]);
		const landedHead = git(repo, ["rev-parse", "HEAD"]);
		const ledger = gitLedger(repo);
		ledger.record({
			head: "claude/s-k2-a",
			workstream: "claude/s-k2",
			commit: landedHead,
		});
		ledger.record({ head: "claude/s-k2-b", workstream: "claude/s-k2" });
		assert.deepEqual(
			ledger.open("claude/s-k2").map((entry) => entry.head),
			["claude/s-k2-a", "claude/s-k2-b"],
		);
		assert.match(
			readFileSync(join(repo, ".git", PULL_REQUEST_LEDGER), "utf8"),
			/claude\/s-k2-b/u,
		);
		git(repo, ["update-ref", "refs/remotes/origin/main", landedHead]);
		assert.deepEqual(
			ledger.open("claude/s-k2").map((entry) => entry.head),
			["claude/s-k2-b"],
		);
	});
});

describe("refusing broad full-repo test sweeps by default", () => {
	it("refuses unfiltered repo-wide test and verification commands", () => {
		for (const command of [
			"pnpm test",
			"pnpm run test:unit",
			"pnpm run test:all",
			"pnpm run check:all",
			"pnpm run verify:full",
			"pnpm run verify:extended",
			"pnpm run validate:final",
			"npm test",
			"mise run test:unit",
			"pnpm turbo run test",
			"pnpm exec turbo run test",
			"npx -y turbo run test",
			"pnpm exec -- turbo run test",
			"turbo run build test",
			"pnpm exec turbo run build test",
			"turbo run test --concurrency=100%",
			"pnpm exec vitest run",
			"vitest run --reporter=dot",
			"taskset -c 0 pnpm run test:all",
			"timeout 300 pnpm run test:unit",
			"git status && pnpm run test:all",
		]) {
			const matched = broadTestSweepIn(command, {});
			assert.ok(matched !== undefined, command);
			assert.equal(
				bash(command, memoryContext()),
				broadTestSweepRefusal(matched),
				command,
			);
		}
	});

	it("allows impacted, package-scoped, file-scoped, and explicitly opted-in test commands", () => {
		for (const command of [
			"pnpm --filter @hobo/ci-core test",
			"pnpm --filter @hobo/iac-alchemy exec vitest run test/ci-fleet-domain.test.ts",
			"pnpm --prefix packages/internal/ci/core test",
			"pnpm -C packages/internal/ci/core test",
			"pnpm exec turbo run test --filter=./packages/internal/ci/core",
			"pnpm exec turbo run test --affected",
			"pnpm run test:changed",
			"pnpm run test:affected",
			"pnpm run test:file packages/internal/providers/iac/alchemy/test/ci-fleet-domain.test.ts",
			"pnpm run test:name 'fleet'",
			"pnpm run agent:check -- --staged",
			"pnpm exec vitest run test/relevant-check-policy.test.ts",
			"vitest run -t 'broad'",
			"node --test scripts/test/agent-session-policy.test.ts",
			"HOBO_ALLOW_BROAD_TESTS=1 pnpm run test:all",
			"rg 'test:unit' AGENTS.md",
			"git commit -m 'stop running pnpm test:all'",
		]) {
			assert.equal(broadTestSweepIn(command, {}), undefined, command);
			assert.equal(bash(command, memoryContext()), undefined, command);
		}
		assert.equal(
			broadTestSweepIn("pnpm run test:all", { HOBO_ALLOW_BROAD_TESTS: "1" }),
			undefined,
		);
	});

	it("refuses broad sweeps across claude, codex, cursor, and copilot hook formats", () => {
		for (const format of ["claude", "codex", "cursor", "copilot"] as const) {
			const result = spawnSync(
				process.execPath,
				["--experimental-strip-types", hook, `--format=${format}`],
				{
					cwd: root,
					encoding: "utf8",
					input: JSON.stringify({
						tool_name: "Bash",
						tool_input: { command: "pnpm run test:all" },
					}),
				},
			);
			if (format === "copilot") {
				assert.equal(result.status, 0);
				assert.match(result.stdout, /"permissionDecision":"deny"/u);
				assert.match(result.stdout, /HOBO_ALLOW_BROAD_TESTS=1/u);
			} else if (format === "cursor") {
				assert.equal(result.status, 2);
				assert.match(result.stdout, /"permission":"deny"/u);
				assert.match(result.stderr, /HOBO_ALLOW_BROAD_TESTS=1/u);
			} else {
				assert.equal(result.status, 2);
				assert.match(result.stderr, /Refusing broad test sweep/u);
			}
		}
	});
});

describe("refusing toolchains HoBo replaced", () => {
	it("refuses running TypeScript through tsx and Cloudflare through wrangler", () => {
		for (const [command, banned] of [
			["tsx scripts/ci/route-runner.mts", "tsx"],
			["npx tsx scripts/ci/route-runner.mts", "tsx"],
			["pnpm --filter @hobo/cli exec tsx src/main.ts", "tsx"],
			["pnpm dlx tsx a.ts", "tsx"],
			["node --import tsx --test scripts/test/a.test.ts", "tsx"],
			["node --import=tsx a.ts", "tsx"],
			["node -r tsx/cjs a.ts", "tsx"],
			["NODE_OPTIONS=--import=tsx node a.ts", "tsx"],
			['NODE_OPTIONS="--import tsx" node a.ts', "tsx"],
			["mise exec -- tsx a.ts", "tsx"],
			["cd apps/cli && node --import tsx a.ts", "tsx"],
			["wrangler deploy", "wrangler"],
			["npx wrangler dev", "wrangler"],
			["pnpm exec wrangler deploy", "wrangler"],
		] as const) {
			assert.equal(bannedToolchainIn(command), banned, command);
			assert.equal(
				bash(command, memoryContext()),
				TOOLCHAIN_REFUSALS[banned],
				command,
			);
		}
	});

	it("allows native type stripping, searches, .tsx files and heredoc text", () => {
		for (const command of [
			"node --experimental-strip-types --test scripts/test/a.test.ts",
			"rg -- '--import tsx' package.json",
			"grep -E 'jsx|tsx|wrangler' docs/a.md",
			'git log --grep="a|tsx"',
			"git grep -n wrangler",
			"pnpm --filter @hobo/ui exec vitest run src/view.tsx",
			"echo done | grep wrangler",
			"cf deploy",
			"pnpm run test:scripts",
			"cat > note.md <<'EOF'\nnever run tsx a.ts\nEOF",
		]) {
			assert.equal(bannedToolchainIn(command), undefined, command);
			assert.equal(bash(command, memoryContext()), undefined, command);
		}
	});
});
