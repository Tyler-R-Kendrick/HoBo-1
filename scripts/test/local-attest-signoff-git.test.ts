import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { generateKeyPairSync } from "node:crypto";
import {
	existsSync,
	readFileSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { delimiter, join } from "node:path";
import { describe, it } from "node:test";
import { fileURLToPath } from "node:url";
import { signStatement } from "../ci/attestation.mts";
import { parsePlan } from "../ci/attested-jobs.mts";
import { git, verifyLocally } from "../ci/local-attest.mts";
import {
	addToWorkflowJob,
	directory,
	IDENTITY,
	rebindToChangedHead,
	releaseBrokenCleanup,
	signoffFixture,
	workflowJobOf,
} from "./support/local-attest-fixtures.ts";

describe("local gh-signoff", () => {
	it("isolates fixture Git configuration inherited from a commit hook", () => {
		const inheritedConfig = join(directory("inherited-config"), "config");
		const inheritedContent = "[user]\n\tname = Inherited User\n";
		writeFileSync(inheritedConfig, inheritedContent);
		for (const injected of [
			{
				GIT_CONFIG_COUNT: "1",
				GIT_CONFIG_KEY_0: "user.name",
				GIT_CONFIG_VALUE_0: "Inherited User",
			},
			{ GIT_CONFIG_PARAMETERS: "'user.name'='Inherited User'" },
			{ GIT_CONFIG: inheritedConfig },
		]) {
			const childEnv: NodeJS.ProcessEnv = { ...process.env, ...injected };
			delete childEnv.NODE_TEST_CONTEXT;
			delete childEnv.NODE_TEST_WORKER_ID;
			const child = spawnSync(
				process.execPath,
				[
					"--import",
					fileURLToPath(new URL("../lib/ts-loader.mts", import.meta.url)),
					"--test",
					"--test-name-pattern=preserves Git config whitespace for the extension to validate",
					fileURLToPath(import.meta.url),
				],
				{
					encoding: "utf8",
					env: childEnv,
					timeout: 30_000,
				},
			);
			assert.equal(child.status, 0, `${child.stdout}\n${child.stderr}`);
			assert.match(
				child.stdout,
				/preserves Git config whitespace for the extension to validate/u,
			);
			assert.equal(readFileSync(inheritedConfig, "utf8"), inheritedContent);
		}
	});

	it("preserves Git config whitespace for the extension to validate", async () => {
		const run = await signoffFixture(false);
		git(run.repo, ["config", "user.name", "  Narrow User  "]);
		git(run.repo, [
			"config",
			"signoff.url",
			"  https://example.invalid/run/1  ",
		]);
		const result = run.command([], { HOBO_SIGNOFF_REQUIRE_REMOTE_REF: "1" });
		assert.equal(result.status, 0, result.stderr);
		assert.deepEqual(
			readFileSync(run.signoffConfig, "utf8").split("\n").slice(0, 2),
			["  Narrow User  ", "  https://example.invalid/run/1  "],
		);
	});

	it("uses the same relative PATH for validation and publication", async () => {
		const run = await signoffFixture(false);
		const gitLog = join(directory("relative-git-log"), "calls");
		writeFileSync(
			join(run.bin, "git"),
			'#!/bin/sh\nprintf "%s|%s\\n" "$PWD" "$*" >> "$HOBO_SIGNOFF_GIT_LOG"\nexec /usr/bin/git "$@"\n',
			{ mode: 0o755 },
		);
		const link = join(run.repo, ".hobo", "attestations-out", "relative-bin");
		symlinkSync(run.bin, link, "dir");
		const result = run.command([], {
			PATH: `.hobo/attestations-out/relative-bin${delimiter}/usr/bin${delimiter}/bin`,
			HOBO_SIGNOFF_REQUIRE_REMOTE_REF: "1",
			HOBO_SIGNOFF_GIT_LOG: gitLog,
		});
		assert.equal(result.status, 0, result.stderr);
		assert.match(
			readFileSync(run.calls, "utf8"),
			/hobo-ci\/local\/pull_request\/ci-guard/u,
		);
		assert.match(
			readFileSync(gitLog, "utf8"),
			/hobo-signoff-git-[^|]+\|init --bare --quiet/u,
		);
	});

	it("does not use a temporary parent inside the checkout", async () => {
		const run = await signoffFixture(false);
		const result = run.command([], {
			TMPDIR: run.repo,
			HOBO_SIGNOFF_REQUIRE_REMOTE_REF: "1",
		});
		assert.equal(result.status, 0, result.stderr);
		const used = readFileSync(run.signoffCwd, "utf8").trim();
		assert.equal(used.startsWith(`${run.repo}/`), false);
		assert.equal(existsSync(used), false);
	});

	it("does not put the temporary Git view in a shared tool cache", async () => {
		const run = await signoffFixture(false);
		const shared = directory("shared-cache");
		const result = run.command([], {
			TMPDIR: shared,
			XDG_CACHE_HOME: shared,
			HOBO_SIGNOFF_REQUIRE_REMOTE_REF: "1",
		});
		assert.equal(result.status, 0, result.stderr);
		const used = readFileSync(run.signoffCwd, "utf8").trim();
		assert.equal(used.startsWith(`${shared}/`), false);
		assert.equal(existsSync(used), false);
	});

	it("refuses when GitHub does not confirm the witnessed target branch", async () => {
		const run = await signoffFixture(false);
		const result = run.command([], {
			HOBO_SIGNOFF_TEST_GH_HEAD: run.target.base,
		});
		assert.notEqual(result.status, 0);
		assert.match(
			result.stderr,
			/selected published branch changed or could not be verified/u,
		);
		assert.equal(existsSync(run.calls), false);
		const inaccessible = run.command([], { HOBO_SIGNOFF_TEST_HEAD_FAIL: "1" });
		assert.notEqual(inaccessible.status, 0);
		assert.match(
			inaccessible.stderr,
			/selected published branch changed or could not be verified/u,
		);
		assert.equal(existsSync(run.calls), false);
	});

	it("refuses a remote branch that changes before a narrow-fetch signoff", async () => {
		const run = await signoffFixture(false);
		git(run.repo, [
			"config",
			"--replace-all",
			"remote.origin.fetch",
			"+refs/heads/main:refs/remotes/origin/main",
		]);
		git(run.repo, ["update-ref", "-d", "refs/remotes/origin/topic"]);
		const wrapper = directory("git-moving-head");
		writeFileSync(
			join(wrapper, "git"),
			`#!/bin/sh
if [ "$1" = ls-remote ] && [ "$2" = --exit-code ] && [ "$5" = refs/heads/topic ]; then
  exit 1
fi
exec /usr/bin/git "$@"
`,
			{ mode: 0o755 },
		);
		const result = run.command([], {
			PATH: `${wrapper}:${run.bin}:${process.env.PATH ?? ""}`,
			HOBO_SIGNOFF_REQUIRE_REMOTE_REF: "1",
		});
		assert.notEqual(result.status, 0);
		assert.match(
			result.stderr,
			/pushed head, base or checkout changed before signoff/u,
		);
		assert.equal(existsSync(run.calls), false);
	});

	it("refuses a base that changes while preparing the target witness", async () => {
		const run = await signoffFixture(false);
		const wrapper = directory("git-moving-base");
		const marker = join(wrapper, "base-seen");
		writeFileSync(
			join(wrapper, "git"),
			`#!/bin/sh
if [ "$1" = ls-remote ] && [ "$2" = --exit-code ] && [ "$5" = refs/heads/main ]; then
  if [ -e "$HOBO_SIGNOFF_BASE_SEEN" ]; then exit 1; fi
  : > "$HOBO_SIGNOFF_BASE_SEEN"
fi
exec /usr/bin/git "$@"
`,
			{ mode: 0o755 },
		);
		const result = run.command([], {
			PATH: `${wrapper}:${run.bin}:${process.env.PATH ?? ""}`,
			HOBO_SIGNOFF_BASE_SEEN: marker,
		});
		assert.notEqual(result.status, 0);
		assert.match(
			result.stderr,
			/pushed head, base or checkout changed before signoff/u,
		);
		assert.equal(existsSync(run.calls), false);
	});

	it("removes the isolated Git view when narrow-fetch publication fails", async () => {
		const run = await signoffFixture(false);
		git(run.repo, [
			"config",
			"--replace-all",
			"remote.origin.fetch",
			"+refs/heads/main:refs/remotes/origin/main",
		]);
		git(run.repo, ["update-ref", "-d", "refs/remotes/origin/topic"]);
		const before = git(run.repo, [
			"for-each-ref",
			"--format=%(refname) %(objectname)",
			"refs/remotes",
		]);
		const result = run.command([], {
			HOBO_SIGNOFF_REQUIRE_REMOTE_REF: "1",
			HOBO_SIGNOFF_TEST_EXIT: "1",
		});
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /Some statuses may already have been posted/u);
		assert.equal(
			existsSync(readFileSync(run.signoffCwd, "utf8").trim()),
			false,
		);
		assert.equal(
			git(run.repo, [
				"for-each-ref",
				"--format=%(refname) %(objectname)",
				"refs/remotes",
			]),
			before,
		);
	});

	it("reports possible publication when the isolated Git view cannot be removed", async () => {
		const run = await signoffFixture(false);
		const result = run.command([], {
			HOBO_SIGNOFF_REQUIRE_REMOTE_REF: "1",
			HOBO_SIGNOFF_BREAK_CLEANUP: "1",
		});
		const scratch = readFileSync(run.signoffCwd, "utf8").trim();
		try {
			assert.notEqual(result.status, 0);
			assert.match(result.stderr, /could not remove temporary Git view/u);
			assert.match(
				result.stderr,
				/some statuses may already have been posted/u,
			);
		} finally {
			releaseBrokenCleanup(scratch);
			rmSync(scratch, { recursive: true, force: true });
		}
	});

	it("preserves the publication failure when cleanup also fails", async () => {
		const run = await signoffFixture(false);
		const result = run.command([], {
			HOBO_SIGNOFF_REQUIRE_REMOTE_REF: "1",
			HOBO_SIGNOFF_BREAK_CLEANUP: "1",
			HOBO_SIGNOFF_TEST_EXIT: "1",
		});
		const scratch = readFileSync(run.signoffCwd, "utf8").trim();
		try {
			assert.notEqual(result.status, 0);
			assert.match(result.stderr, /gh-signoff failed/u);
			assert.match(result.stderr, /could not remove temporary Git view/u);
		} finally {
			releaseBrokenCleanup(scratch);
			rmSync(scratch, { recursive: true, force: true });
		}
	});

	it("reports only jobs a machine without Docker could actually cover", async () => {
		const run = await signoffFixture(false);
		assert.equal(run.envelope.statement.environment.dockerEngine, false);
		const result = run.command();
		assert.equal(result.status, 0, result.stderr);
		assert.deepEqual(readFileSync(run.calls, "utf8").trim().split("\n"), [
			"signoff",
			"create",
			"--commit",
			run.head,
			"hobo-ci/local/pull_request/ci-guard",
			"hobo-ci/local/pull_request/secret-scan",
		]);
	});

	it("does not sign the impact gate for a simulated merge-group commit", async () => {
		const run = await signoffFixture();
		const result = run.command(["--event=merge_group"]);
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /attestation covers no job/u);
		assert.equal(existsSync(run.calls), false);
	});

	it("refuses dirty, tampered, stale-base, and wrong-head records before calling gh", async () => {
		const run = await signoffFixture();
		writeFileSync(join(run.repo, "untracked.txt"), "dirty");
		assert.match(run.command().stderr, /working tree is not clean/u);
		rmSync(join(run.repo, "untracked.txt"));
		const original = readFileSync(run.file, "utf8");
		const tampered = JSON.parse(original);
		tampered.statement.finishedAt = "2020-01-01T00:00:00Z";
		writeFileSync(run.file, JSON.stringify(tampered));
		assert.match(run.command().stderr, /signature does not verify/u);
		writeFileSync(run.file, original);
		const otherHead = git(run.repo, [
			...IDENTITY,
			"commit-tree",
			"HEAD^{tree}",
			"-p",
			run.head,
			"-m",
			"same tree",
		]);
		git(run.repo, ["checkout", "--quiet", "--detach", otherHead]);
		assert.match(run.command().stderr, /different HEAD/u);
		git(run.repo, ["checkout", "--quiet", "main"]);
		git(run.repo, ["push", "--quiet", "origin", "HEAD:refs/heads/main"]);
		assert.match(run.command().stderr, /base origin\/main changed/u);
		assert.equal(existsSync(run.calls), false);
	});

	it("refuses another key, an unknown event, or an unreachable base", async () => {
		const run = await signoffFixture();
		const other = generateKeyPairSync("ed25519").privateKey;
		const key = join(directory("other-signoff-key"), "key.pem");
		writeFileSync(key, other.export({ type: "pkcs8", format: "pem" }), {
			mode: 0o600,
		});
		assert.match(
			run.command([], { HOBO_CI_ATTESTOR_KEY: key }).stderr,
			/not a trusted attestor/u,
		);
		assert.match(run.command(["--event=push"]).stderr, /unknown event/u);
		git(run.repo, [
			"remote",
			"set-url",
			"origin",
			join(directory("absent"), "remote"),
		]);
		assert.match(run.command().stderr, /could not read origin\/main/u);
		assert.equal(existsSync(run.calls), false);
	});

	it("refuses a covered job whose workflow has drifted from its local description", async () => {
		const run = await signoffFixture(false, true);
		const result = run.command();
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /workflow job ci-guard differs/u);
		assert.equal(existsSync(run.calls), false);
	});

	it("surfaces gh-signoff failures without pretending publication was atomic", async () => {
		const run = await signoffFixture();
		const result = run.command([], { HOBO_SIGNOFF_TEST_EXIT: "1" });
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /Some statuses may already have been posted/u);
	});

	it("refuses a different target repository, host, or GitHub base before posting", async () => {
		for (const extra of [
			{ HOBO_SIGNOFF_TEST_BASE_REPO: "other/app" },
			{ GH_REPO: "other/app", HOBO_SIGNOFF_TEST_SELECTED_REPO: "other/app" },
			{ GH_HOST: "other.example" },
			{ HOBO_SIGNOFF_TEST_GH_BASE: "a".repeat(40) },
			{ HOBO_SIGNOFF_TEST_API_FAIL: "1" },
		]) {
			const run = await signoffFixture();
			const result = run.command([], extra);
			assert.notEqual(result.status, 0);
			assert.match(result.stderr, /GitHub target and live base match/u);
			assert.equal(existsSync(run.calls), false);
		}
	});

	it("refuses older local records without per-event command evidence", async () => {
		const run = await signoffFixture();
		const statement = {
			...run.envelope.statement,
			results: run.envelope.statement.results.map(
				({ eventChecks: _checks, ...entry }) => entry,
			),
		};
		writeFileSync(
			run.file,
			JSON.stringify(signStatement(statement, run.privateKey)),
		);
		const result = run.command();
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /no per-event command evidence/u);
		assert.equal(existsSync(run.calls), false);
	});

	it("refuses cached-era local records while preserving workflow verification", async () => {
		const run = await signoffFixture(false);
		const statement = {
			...run.envelope.statement,
			results: run.envelope.statement.results.map(
				({ executionMode: _mode, ...entry }) => entry,
			),
		};
		const oldRecord = JSON.stringify(signStatement(statement, run.privateKey));
		writeFileSync(run.file, oldRecord);
		assert.equal(
			verifyLocally({
				cwd: run.repo,
				baseRef: "origin/main",
				event: "pull_request",
				envelopeText: oldRecord,
				nowMs: Date.now(),
			}).attested,
			true,
		);
		const result = run.command();
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /does not prove each step ran individually/u);
		assert.equal(existsSync(run.calls), false);
	});

	it("refuses changed skip metadata and a removed release-image guard", async () => {
		const guardRun = await signoffFixture(false);
		const planPath = "scripts/ci/attested-jobs.json";
		const plan = JSON.parse(
			readFileSync(join(guardRun.repo, planPath), "utf8"),
		);
		const guard = plan.jobs.find(
			(job: { id: string }) => job.id === "ci-guard",
		);
		const check = guard.steps.find(
			(step: { name?: string; local?: string }) =>
				step.name === "Run lanes" && step.local === "run",
		);
		check.local = "skip";
		check.reason = "incorrectly skip a substantive assertion";
		const skipped = rebindToChangedHead(guardRun, {
			[planPath]: JSON.stringify(plan),
		});
		assert.notEqual(skipped.status, 0);
		assert.match(skipped.stderr, /local job policy for ci-guard differs/u);
		assert.equal(existsSync(guardRun.calls), false);
	});

	it("refuses workflow semantics or skipped local action changes absent from the base", async () => {
		const workflowRun = await signoffFixture(false);
		const path = ".github/workflows/hobo-ci.yml";
		const workflow = addToWorkflowJob(
			readFileSync(join(workflowRun.repo, path), "utf8"),
			workflowJobOf("ci-guard"),
			"    continue-on-error: true\n",
		);
		const changedWorkflow = rebindToChangedHead(workflowRun, {
			[path]: workflow,
		});
		assert.notEqual(changedWorkflow.status, 0);
		assert.match(
			changedWorkflow.stderr,
			/workflow job or workflow settings for ci-guard changed/u,
		);
		assert.equal(existsSync(workflowRun.calls), false);

		const actionRun = await signoffFixture(false);
		const action = ".github/actions/ci-runner-preflight/action.yml";
		const changedAction = rebindToChangedHead(actionRun, {
			[action]: `${readFileSync(join(actionRun.repo, action), "utf8")}\n# changed\n`,
		});
		assert.notEqual(changedAction.status, 0);
		assert.match(
			changedAction.stderr,
			/skipped local action or its dependencies in ci-guard changed/u,
		);
		assert.equal(existsSync(actionRun.calls), false);
	});

	it("refuses a changed helper of a skipped action, even if the action itself is unchanged", async () => {
		const run = await signoffFixture(false);
		const helper = "scripts/ci/memory-env.mts";
		const result = rebindToChangedHead(run, {
			[helper]: `${readFileSync(join(run.repo, helper), "utf8")}\n// changed\n`,
		});
		assert.notEqual(result.status, 0);
		assert.match(
			result.stderr,
			/skipped local action or its dependencies in ci-guard changed/u,
		);
		assert.equal(existsSync(run.calls), false);
	});

	it("refuses a previously unknown skipped local action", async () => {
		const run = await signoffFixture(false, false, [], (files) => {
			for (const path of [
				"scripts/ci/attested-jobs.json",
				".github/workflows/hobo-ci.yml",
			]) {
				files[path] = (files[path] ?? "").replaceAll(
					"$/.github/actions/ci-runner-preflight",
					"$/.github/actions/unknown-helper",
				);
			}
			files[".github/actions/unknown-helper/action.yml"] =
				"name: unreviewed\nruns:\n  using: composite\n  steps: []\n";
		});
		const result = run.command();
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /unknown skipped local action in ci-guard/u);
		assert.equal(existsSync(run.calls), false);
	});

	it("refuses a trusted policy that depends on unknown GitHub inputs", async () => {
		for (const condition of [
			"vars.REQUIRE_CHECK == 'yes'",
			"secrets.REQUIRE_CHECK != ''",
			"github.event.pull_request.number != ''",
		]) {
			const run = await signoffFixture(false, false, [], (files) => {
				const path = "scripts/ci/attested-jobs.json";
				const plan = JSON.parse(files[path] ?? "");
				const job = plan.jobs.find(
					(entry: { id: string }) => entry.id === "ci-guard",
				);
				job.steps.find((entry: { local: string }) => entry.local === "run").if =
					condition;
				files[path] = JSON.stringify(plan);
			});
			const result = run.command();
			assert.notEqual(result.status, 0);
			assert.match(result.stderr, /GitHub values unavailable locally/u);
			assert.equal(existsSync(run.calls), false);
		}
	});

	it("refuses unknown values in job-level expressions", async () => {
		const run = await signoffFixture(false, false, [], (files) => {
			const path = "scripts/ci/attested-jobs.json";
			const plan = JSON.parse(files[path] ?? "");
			const job = plan.jobs.find(
				(entry: { id: string }) => entry.id === "ci-guard",
			);
			job.env.REQUIRED_POLICY = "${{ vars.REQUIRED_POLICY }}";
			files[path] = JSON.stringify(plan);
		});
		const result = run.command();
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /GitHub values unavailable locally/u);
		assert.equal(existsSync(run.calls), false);
	});

	it("encodes branch slashes when checking the GitHub base", async () => {
		const run = await signoffFixture(false);
		git(run.repo, [
			"push",
			"--quiet",
			"origin",
			"base:refs/heads/feature/base",
		]);
		git(run.repo, [
			"fetch",
			"--quiet",
			"origin",
			"+refs/heads/feature/base:refs/remotes/origin/feature/base",
		]);
		const result = run.command(["--base=origin/feature/base"]);
		assert.equal(result.status, 0, result.stderr);
		assert.match(
			readFileSync(run.apiCalls, "utf8"),
			/branches\/feature%2Fbase/u,
		);
	});

	it("removes scp-style userinfo from the base remote passed to gh", async () => {
		const run = await signoffFixture(false);
		const wrapper = directory("git-wrapper");
		writeFileSync(
			join(wrapper, "git"),
			`#!/bin/sh
if [ "$1" = remote ] && [ "$2" = get-url ]; then
  printf '%s\\n' 'credential-sentinel@github.com:acme/app.git'
  exit 0
fi
exec /usr/bin/git "$@"
`,
			{ mode: 0o755 },
		);
		const result = run.command([], {
			PATH: `${wrapper}:${run.bin}:${process.env.PATH ?? ""}`,
		});
		assert.equal(result.status, 0, result.stderr);
		const seen = readFileSync(run.repoCalls, "utf8");
		assert.match(seen, /https:\/\/github.com\/acme\/app.git/u);
		assert.doesNotMatch(
			`${seen}\n${result.stderr}\n${result.stdout}`,
			/credential-sentinel/u,
		);
	});

	it("disables interactive git authentication before reading the remote base", async () => {
		const run = await signoffFixture(false);
		const wrapper = directory("git-no-prompt");
		const captured = join(wrapper, "environment");
		writeFileSync(
			join(wrapper, "git"),
			`#!/bin/sh
if [ "$1" = ls-remote ]; then
  printf '%s\\n%s\\n%s\\n' "$GIT_TERMINAL_PROMPT" "$SSH_ASKPASS_REQUIRE" "$GCM_INTERACTIVE" > "$HOBO_GIT_ENV_LOG"
  exit 1
fi
exec /usr/bin/git "$@"
`,
			{ mode: 0o755 },
		);
		const result = run.command([], {
			PATH: `${wrapper}:${run.bin}:${process.env.PATH ?? ""}`,
			HOBO_GIT_ENV_LOG: captured,
		});
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /could not read origin\/main/u);
		assert.deepEqual(readFileSync(captured, "utf8").trim().split("\n"), [
			"0",
			"never",
			"Never",
		]);
		assert.equal(existsSync(run.calls), false);
	});

	it("keeps safe jobs signable when an unrelated workflow job changes", async () => {
		const run = await signoffFixture(false);
		const path = ".github/workflows/hobo-ci.yml";
		const unrelated = "main_workspace_tests";
		assert.ok(
			!parsePlan(readFileSync("scripts/ci/attested-jobs.json", "utf8")).some(
				(job) => (job.workflowJob ?? job.id) === unrelated,
			),
		);
		const workflow = addToWorkflowJob(
			readFileSync(join(run.repo, path), "utf8"),
			unrelated,
			"    continue-on-error: false\n",
		);
		const result = rebindToChangedHead(run, { [path]: workflow });
		assert.equal(result.status, 0, result.stderr);
		assert.match(
			readFileSync(run.calls, "utf8"),
			/hobo-ci\/local\/pull_request\/ci-guard/u,
		);
	});
});
