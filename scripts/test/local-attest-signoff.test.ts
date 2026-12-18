import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import { signStatement } from "../ci/attestation.mts";
import {
	git,
	publishAttestation,
	resolveRunTarget,
	signoffLocalRun,
	verifyLocally,
} from "../ci/local-attest.mts";
import {
	commit,
	directory,
	IDENTITY,
	signoffFixture,
	supportsNoLazyFetch,
	unprovedHeadMessage,
} from "./support/local-attest-fixtures.ts";

describe("local gh-signoff", () => {
	it("publishes and locally verifies the group when the reviewed base policy matches", async () => {
		const run = await signoffFixture();
		const envelopeText = readFileSync(run.file, "utf8");
		const verdict = verifyLocally({
			cwd: run.repo,
			baseRef: "origin/main",
			event: "pull_request",
			envelopeText,
			nowMs: Date.now(),
		});
		assert.equal(verdict.attested, true);
		if (verdict.attested)
			assert.ok(verdict.jobs.includes("pr_gate_validation"));
		const result = publishAttestation({
			cwd: run.repo,
			remote: "origin",
			envelopeText,
		});
		assert.equal(result.path, `attestations/${run.target.tree}.json`);
	});

	it("posts only the passed pull-request jobs for the exact pushed head", async () => {
		const run = await signoffFixture();
		const result = run.command();
		assert.equal(result.status, 0, result.stderr);
		const posted = [
			"pr_gate_validation",
			"workspace_tests",
			"pr_affected",
			"scripts-tests",
			"ci-guard",
			"secret-scan",
		].map((job) => `hobo-ci/local/pull_request/${job}`);
		assert.deepEqual(readFileSync(run.calls, "utf8").trim().split("\n"), [
			"signoff",
			"create",
			"--commit",
			run.head,
			...posted,
		]);
		assert.deepEqual(readFileSync(run.ghEnv, "utf8").trim().split("\n"), [
			"github.com",
			"github.com/acme/app",
		]);
		assert.match(
			result.stdout,
			new RegExp(`posted ${posted.length} local signoff`, "u"),
		);
	});

	it("signs only an exact active merge-group commit and rechecks it around publication", async () => {
		const run = await signoffFixture();
		const base = git(run.repo, ["rev-parse", "refs/remotes/origin/main"]);
		const group = `gh-readonly-queue/main/pr-17-${base}`;
		git(run.repo, ["push", "--quiet", "origin", `HEAD:refs/heads/${group}`]);
		const queue = join(run.prDir, "queue.json");
		writeFileSync(
			queue,
			JSON.stringify({
				data: {
					repository: {
						pullRequest: {
							state: "OPEN",
							baseRefName: "main",
							mergeQueueEntry: {
								state: "AWAITING_CHECKS",
								baseCommit: { oid: base },
								headCommit: { oid: run.head },
							},
						},
					},
				},
			}),
		);
		const args = [`--merge-group-ref=${group}`, "--pr=17"];
		const rejected = run.command(args, { HOBO_SIGNOFF_QUEUE: queue });
		assert.notEqual(rejected.status, 0);
		assert.match(
			rejected.stderr,
			/does not prove execution on the exact merge-group commit/u,
		);
		assert.equal(existsSync(run.calls), false);
		const statement = { ...run.envelope.statement, testedCommit: run.head };
		writeFileSync(
			run.file,
			JSON.stringify(signStatement(statement, run.privateKey)),
		);
		const stale = run.command(args, {
			HOBO_SIGNOFF_QUEUE: queue,
			HOBO_SIGNOFF_QUEUE_CHANGE_AT: "2",
		});
		assert.notEqual(stale.status, 0);
		assert.match(
			stale.stderr,
			/merge-group entry or its published ref changed/u,
		);
		assert.equal(existsSync(run.calls), false);
		const result = run.command(args, { HOBO_SIGNOFF_QUEUE: queue });
		assert.equal(result.status, 0, result.stderr);
		assert.match(
			readFileSync(run.calls, "utf8"),
			/hobo-ci\/local\/merge_group\/pr_gate_validation/u,
		);
		rmSync(run.calls);
		const during = run.command(args, {
			HOBO_SIGNOFF_QUEUE: queue,
			HOBO_SIGNOFF_QUEUE_CHANGE_AT: "3",
		});
		assert.notEqual(during.status, 0);
		assert.match(
			during.stderr,
			/changed during publication; some statuses may already have been posted/u,
		);
		assert.equal(existsSync(run.calls), true);
	});

	it("signs a pushed head with a narrow fetch configuration without changing the checkout refs", async () => {
		const run = await signoffFixture(false);
		git(run.repo, ["config", "user.name", "Narrow User"]);
		git(run.repo, ["config", "signoff.url", "https://example.invalid/run/1"]);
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
		assert.equal(git(run.repo, ["branch", "-r", "--contains", run.head]), "");
		const result = run.command([], { HOBO_SIGNOFF_REQUIRE_REMOTE_REF: "1" });
		assert.equal(result.status, 0, result.stderr);
		assert.doesNotMatch(result.stderr, /info\/grafts is deprecated/u);
		assert.match(
			readFileSync(run.calls, "utf8"),
			/hobo-ci\/local\/pull_request\/ci-guard/u,
		);
		assert.deepEqual(
			readFileSync(run.signoffConfig, "utf8").trim().split("\n"),
			["Narrow User", "https://example.invalid/run/1"],
		);
		const signoffCwd = readFileSync(run.signoffCwd, "utf8").trim();
		assert.notEqual(signoffCwd, run.repo);
		assert.equal(existsSync(signoffCwd), false);
		assert.equal(
			git(run.repo, [
				"for-each-ref",
				"--format=%(refname) %(objectname)",
				"refs/remotes",
			]),
			before,
		);
	});

	it("signs a verified fork PR head without a target branch or tracking ref", async () => {
		const run = await signoffFixture(false);
		git(run.repo, ["push", "--quiet", "origin", ":refs/heads/topic"]);
		git(run.repo, ["update-ref", "-d", "refs/remotes/origin/topic"]);
		const before = git(run.repo, ["show-ref"]);
		const result = run.command([], {
			HOBO_SIGNOFF_TEST_PR: "1",
			HOBO_SIGNOFF_REQUIRE_REMOTE_REF: "1",
		});
		assert.equal(result.status, 0, result.stderr);
		assert.match(
			readFileSync(run.calls, "utf8"),
			/hobo-ci\/local\/pull_request\/ci-guard/u,
		);
		assert.match(readFileSync(run.repoCalls, "utf8"), /pr view/u);
		assert.equal(git(run.repo, ["show-ref"]), before);
		assert.equal(
			existsSync(readFileSync(run.signoffCwd, "utf8").trim()),
			false,
		);
	});

	it("uses a verified PR when listing all remote branches fails", async () => {
		const run = await signoffFixture(false);
		const wrapper = directory("git-unavailable-branch-list");
		writeFileSync(
			join(wrapper, "git"),
			`#!/bin/sh
if [ "$1" = ls-remote ] && [ "$2" = --heads ]; then exit 1; fi
exec /usr/bin/git "$@"
`,
			{ mode: 0o755 },
		);
		const env = {
			PATH: `${wrapper}:${run.bin}:${process.env.PATH ?? ""}`,
			HOBO_SIGNOFF_REQUIRE_REMOTE_REF: "1",
		};
		const refused = run.command([], env);
		assert.notEqual(refused.status, 0);
		assert.match(refused.stderr, /could not list.*pull request/u);
		assert.equal(existsSync(run.calls), false);
		const result = run.command([], { ...env, HOBO_SIGNOFF_TEST_PR: "1" });
		assert.equal(result.status, 0, result.stderr);
		assert.match(
			readFileSync(run.calls, "utf8"),
			/hobo-ci\/local\/pull_request\/ci-guard/u,
		);
	});

	it("keeps the fleet's branch proof when another branch gains the same head", async () => {
		const run = await signoffFixture(false);
		const remote = git(run.repo, ["remote", "get-url", "origin"]);
		const sign = () =>
			signoffLocalRun({
				cwd: run.repo,
				baseRef: "origin/main",
				event: "pull_request",
				envelopeText: readFileSync(run.file, "utf8"),
				privateKey: run.privateKey,
				nowMs: Date.now(),
				env: run.environment({ HOBO_SIGNOFF_REQUIRE_REMOTE_REF: "1" }),
				expectedPublished: { kind: "branch", branch: "topic", tip: run.head },
			});
		git(remote, ["update-ref", "refs/heads/a-alias", run.head]);
		await sign();
		assert.match(
			readFileSync(run.calls, "utf8"),
			/hobo-ci\/local\/pull_request\/ci-guard/u,
		);
		rmSync(run.calls);
		git(remote, ["update-ref", "refs/heads/topic", run.target.base]);
		await assert.rejects(sign(), /pushed head, base or checkout changed/u);
		assert.equal(existsSync(run.calls), false);
		git(remote, ["update-ref", "-d", "refs/heads/topic"]);
		await assert.rejects(sign(), /pushed head, base or checkout changed/u);
		assert.equal(existsSync(run.calls), false);
	});

	it("rechecks a pinned ancestor and requires a Git version that cannot lazy fetch", async () => {
		const run = await signoffFixture(false);
		const descendant = git(run.repo, [
			...IDENTITY,
			"commit-tree",
			`${run.head}^{tree}`,
			"-p",
			run.head,
			"-m",
			"descendant",
		]);
		git(run.repo, [
			"push",
			"--quiet",
			"origin",
			`${descendant}:refs/heads/topic`,
		]);
		const remote = git(run.repo, ["remote", "get-url", "origin"]);
		git(remote, ["update-ref", "refs/heads/a-alias", run.head]);
		const sign = (tip: string, extra: NodeJS.ProcessEnv = {}) =>
			signoffLocalRun({
				cwd: run.repo,
				baseRef: "origin/main",
				event: "pull_request",
				envelopeText: readFileSync(run.file, "utf8"),
				privateKey: run.privateKey,
				nowMs: Date.now(),
				env: run.environment({
					HOBO_SIGNOFF_REQUIRE_REMOTE_REF: "1",
					HOBO_SIGNOFF_TEST_GH_HEAD: tip,
					...extra,
				}),
				expectedPublished: { kind: "branch", branch: "topic", tip },
			});
		if (supportsNoLazyFetch()) {
			await sign(descendant);
			rmSync(run.calls);
		} else {
			await assert.rejects(sign(descendant), /Git 2\.45 or newer/u);
			assert.equal(existsSync(run.calls), false);
		}
		const wrapper = directory("git-old-pinned-ancestor");
		writeFileSync(
			join(wrapper, "git"),
			`#!/bin/sh
if [ "$1" = --no-lazy-fetch ]; then exit 1; fi
exec /usr/bin/git "$@"
`,
			{ mode: 0o755 },
		);
		const oldGit = { PATH: `${wrapper}:${run.bin}:${process.env.PATH ?? ""}` };
		const previousPath = process.env.PATH;
		process.env.PATH = oldGit.PATH;
		try {
			await assert.rejects(sign(descendant, oldGit), /Git 2\.45 or newer/u);
			assert.equal(existsSync(run.calls), false);
			git(remote, ["update-ref", "refs/heads/topic", run.head]);
			await sign(run.head, oldGit);
			assert.equal(existsSync(run.calls), true);
		} finally {
			if (previousPath === undefined) delete process.env.PATH;
			else process.env.PATH = previousPath;
		}
	});

	it("refuses malformed or conflicting fleet branch proofs", async () => {
		const run = await signoffFixture(false);
		const input = {
			cwd: run.repo,
			baseRef: "origin/main",
			event: "pull_request" as const,
			envelopeText: readFileSync(run.file, "utf8"),
			privateKey: run.privateKey,
			nowMs: Date.now(),
			env: run.environment(),
		};
		await assert.rejects(
			signoffLocalRun({
				...input,
				expectedPublished: {
					kind: "branch",
					branch: "bad..ref",
					tip: run.head,
				},
			}),
			/invalid fleet preflight proof/u,
		);
		await assert.rejects(
			signoffLocalRun({
				...input,
				expectedPublished: {
					kind: "branch",
					branch: "topic",
					tip: "not-a-sha",
				},
			}),
			/invalid fleet preflight proof/u,
		);
		await assert.rejects(
			signoffLocalRun({
				...input,
				prNumber: 17,
				expectedPublished: { kind: "branch", branch: "topic", tip: run.head },
			}),
			/invalid fleet preflight proof/u,
		);
		assert.equal(existsSync(run.calls), false);
	});

	it("honors an explicit PR for detached and same-repository heads", async () => {
		const fork = await signoffFixture(false);
		git(fork.repo, ["push", "--quiet", "origin", ":refs/heads/topic"]);
		git(fork.repo, ["checkout", "--quiet", "--detach"]);
		const detached = fork.command(["--pr=17"], {
			HOBO_SIGNOFF_TEST_PR: "1",
			HOBO_SIGNOFF_REQUIRE_REMOTE_REF: "1",
		});
		assert.equal(detached.status, 0, detached.stderr);
		assert.doesNotMatch(readFileSync(fork.repoCalls, "utf8"), /pr view/u);
		const same = await signoffFixture(false);
		const result = same.command(["--pr=17"], {
			HOBO_SIGNOFF_TEST_PR: "1",
			HOBO_SIGNOFF_PR_SAME: "1",
		});
		assert.equal(result.status, 0, result.stderr);
	});

	it("refuses a changed or explicitly wrong PR before posting", async () => {
		const changed = await signoffFixture(false);
		git(changed.repo, ["push", "--quiet", "origin", ":refs/heads/topic"]);
		const closed = changed.command(["--pr=17"], {
			HOBO_SIGNOFF_TEST_PR: "1",
			HOBO_SIGNOFF_PR_CLOSE_AT: "3",
		});
		assert.notEqual(closed.status, 0);
		assert.match(
			closed.stderr,
			/pull request.*changed|pull request.*verified/u,
		);
		assert.equal(existsSync(changed.calls), false);
		const wrong = await signoffFixture(false);
		const result = wrong.command(["--pr=99"], { HOBO_SIGNOFF_TEST_PR: "1" });
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /pull request/u);
		assert.equal(existsSync(wrong.calls), false);
	});

	it("rejects invalid or repeated PR options before publication", async () => {
		const run = await signoffFixture(false);
		for (const args of [
			["--pr"],
			["--pr=0"],
			["--pr=1", "--pr=2"],
			["--pr=1.5"],
			["--pr=9007199254740992"],
		]) {
			const result = run.command(args);
			assert.notEqual(result.status, 0);
			assert.match(result.stderr, /--pr must be specified once/u);
		}
		assert.equal(existsSync(run.calls), false);
	});

	it("refuses a checkout changed during the final PR verification", async () => {
		const run = await signoffFixture(false);
		const result = run.command(["--pr=17"], {
			HOBO_SIGNOFF_TEST_PR: "1",
			HOBO_SIGNOFF_PR_DIRTY_AT: "4",
		});
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /checkout changed before signoff/u);
		assert.equal(existsSync(run.calls), false);
	});

	it("does not sign an unpushed head with a narrow fetch configuration", async () => {
		const run = await signoffFixture(false);
		git(run.repo, [
			"config",
			"--replace-all",
			"remote.origin.fetch",
			"+refs/heads/main:refs/remotes/origin/main",
		]);
		git(run.repo, ["push", "--quiet", "origin", ":refs/heads/topic"]);
		git(run.repo, ["update-ref", "-d", "refs/remotes/origin/topic"]);
		const result = run.command([], { HOBO_SIGNOFF_REQUIRE_REMOTE_REF: "1" });
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, unprovedHeadMessage());
		assert.equal(existsSync(run.calls), false);
	});

	it("refuses a clean-looking checkout whose HEAD has a replacement tree", async () => {
		const run = await signoffFixture(false);
		const replacement = commit(run.repo, {
			"replacement.txt": "different tree\n",
		});
		git(run.repo, ["reset", "--hard", run.head]);
		const rawEnv = { ...process.env };
		delete rawEnv.GIT_NO_REPLACE_OBJECTS;
		delete rawEnv.GIT_GRAFT_FILE;
		const raw = (args: string[]) => {
			const result = spawnSync("git", args, {
				cwd: run.repo,
				env: rawEnv,
				encoding: "utf8",
			});
			assert.equal(result.status, 0, result.stderr);
			return result.stdout.trim();
		};
		raw(["replace", run.head, replacement]);
		git(run.repo, ["pack-refs", "--all"]);
		raw(["reset", "--hard", run.head]);
		assert.equal(raw(["status", "--porcelain"]), "");
		assert.notEqual(git(run.repo, ["status", "--porcelain"]), "");
		assert.throws(
			() => resolveRunTarget({ cwd: run.repo, baseRef: "origin/main" }),
			/replacement refs are present/u,
		);
		const result = run.command();
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /replacement refs are present/u);
		assert.equal(existsSync(run.calls), false);
	});

	it("refuses graft metadata from the common directory of a linked worktree", async () => {
		const run = await signoffFixture(false);
		const common = git(run.repo, [
			"rev-parse",
			"--path-format=absolute",
			"--git-common-dir",
		]);
		mkdirSync(join(common, "info"), { recursive: true });
		writeFileSync(join(common, "info", "grafts"), `${run.head}\n`);
		assert.throws(
			() => resolveRunTarget({ cwd: run.repo, baseRef: "origin/main" }),
			/graft metadata is present/u,
		);
		const result = run.command();
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /graft metadata is present/u);
		assert.equal(existsSync(run.calls), false);
		const linked = join(directory("graft-worktree"), "checkout");
		git(run.repo, ["worktree", "add", "--quiet", "--detach", linked, run.head]);
		assert.throws(
			() => resolveRunTarget({ cwd: linked, baseRef: "origin/main" }),
			/graft metadata is present/u,
		);
	});

	it("accepts a tested head that is an ancestor of a known live target tip", async (t) => {
		if (!supportsNoLazyFetch()) {
			t.skip("Git before 2.45 cannot prove ancestry without lazy fetching");
			return;
		}
		const run = await signoffFixture(false);
		const descendant = git(run.repo, [
			...IDENTITY,
			"commit-tree",
			"HEAD^{tree}",
			"-p",
			run.head,
			"-m",
			"advanced remote",
		]);
		git(run.repo, [
			"push",
			"--quiet",
			"origin",
			`${descendant}:refs/heads/topic`,
		]);
		git(run.repo, [
			"config",
			"--replace-all",
			"remote.origin.fetch",
			"+refs/heads/main:refs/remotes/origin/main",
		]);
		git(run.repo, ["update-ref", "-d", "refs/remotes/origin/topic"]);
		git(run.repo, ["fetch", "--quiet", "origin", "topic"]);
		git(run.repo, ["fetch", "--quiet", "origin", "main"]);
		const result = run.command([], {
			HOBO_SIGNOFF_REQUIRE_REMOTE_REF: "1",
			HOBO_SIGNOFF_TEST_GH_HEAD: descendant,
		});
		assert.equal(result.status, 0, result.stderr);
		assert.match(
			readFileSync(run.calls, "utf8"),
			/hobo-ci\/local\/pull_request\/ci-guard/u,
		);
	});

	it("supports old Git for exact heads and PRs, but refuses unsafe ancestry", async () => {
		const useOldGit = (run: Awaited<ReturnType<typeof signoffFixture>>) => {
			writeFileSync(
				join(run.bin, "git"),
				'#!/bin/sh\nif [ "$1" = --no-lazy-fetch ]; then exit 129; fi\nexec /usr/bin/git "$@"\n',
				{ mode: 0o755 },
			);
		};
		const exact = await signoffFixture(false);
		useOldGit(exact);
		const exactResult = exact.command([], {
			HOBO_SIGNOFF_REQUIRE_REMOTE_REF: "1",
		});
		assert.equal(exactResult.status, 0, exactResult.stderr);

		const ancestor = await signoffFixture(false);
		const descendant = git(ancestor.repo, [
			...IDENTITY,
			"commit-tree",
			"HEAD^{tree}",
			"-p",
			ancestor.head,
			"-m",
			"advanced remote",
		]);
		git(ancestor.repo, [
			"push",
			"--quiet",
			"origin",
			`${descendant}:refs/heads/topic`,
		]);
		useOldGit(ancestor);
		const refused = ancestor.command([], {
			HOBO_SIGNOFF_TEST_GH_HEAD: descendant,
		});
		assert.notEqual(refused.status, 0);
		assert.match(refused.stderr, /Git 2\.45 or newer/u);
		assert.equal(existsSync(ancestor.calls), false);
		const verifiedPr = ancestor.command([], {
			HOBO_SIGNOFF_TEST_GH_HEAD: descendant,
			HOBO_SIGNOFF_TEST_PR: "1",
			HOBO_SIGNOFF_REQUIRE_REMOTE_REF: "1",
		});
		assert.equal(verifiedPr.status, 0, verifiedPr.stderr);
	});

	it("does not lazily fetch an unknown branch tip from a partial clone", async (t) => {
		if (!supportsNoLazyFetch()) {
			t.skip("Git before 2.45 cannot run the guarded ancestry probe");
			return;
		}
		const run = await signoffFixture(false);
		const remote = git(run.repo, ["remote", "get-url", "origin"]);
		git(remote, ["config", "uploadpack.allowFilter", "true"]);
		git(run.repo, ["config", "remote.origin.promisor", "true"]);
		git(run.repo, ["config", "remote.origin.partialclonefilter", "blob:none"]);
		git(run.repo, ["update-ref", "-d", "refs/remotes/origin/topic"]);
		const parent = directory("partial-writer");
		const writer = join(parent, "writer");
		git(parent, ["clone", "--quiet", "--branch", "topic", remote, writer]);
		const descendant = commit(writer, { "advanced.txt": "remote only\n" });
		git(writer, ["push", "--quiet", "origin", "HEAD:refs/heads/topic"]);
		const objectState = () =>
			git(run.repo, ["--no-lazy-fetch", "cat-file", "--batch-check"], {
				input: `${descendant}\n`,
				env: { GIT_NO_LAZY_FETCH: "1" },
			});
		assert.equal(objectState(), `${descendant} missing`);
		const result = run.command([], { HOBO_SIGNOFF_TEST_GH_HEAD: descendant });
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, /not verifiably on a branch of origin/u);
		assert.equal(existsSync(run.calls), false);
		assert.equal(objectState(), `${descendant} missing`);
		git(run.repo, ["fetch", "--quiet", "origin", "topic"]);
		const fetched = run.command([], {
			HOBO_SIGNOFF_TEST_GH_HEAD: descendant,
			HOBO_SIGNOFF_REQUIRE_REMOTE_REF: "1",
		});
		assert.equal(fetched.status, 0, fetched.stderr);
	});

	it("does not trust a stale ref or a different remote when the target lacks HEAD", async () => {
		const run = await signoffFixture(false);
		git(run.repo, ["push", "--quiet", "origin", ":refs/heads/topic"]);
		git(run.repo, ["update-ref", "refs/remotes/origin/topic", run.head]);
		const other = directory("signoff-other-remote");
		git(other, ["init", "--bare", "--quiet"]);
		git(run.repo, ["remote", "add", "other", other]);
		git(run.repo, ["push", "--quiet", "other", "HEAD:refs/heads/topic"]);
		const result = run.command();
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, unprovedHeadMessage());
		assert.equal(existsSync(run.calls), false);
	});

	it("does not infer ancestry from an unrelated branch with a missing parent", async () => {
		const run = await signoffFixture(false);
		const remote = git(run.repo, ["remote", "get-url", "origin"]);
		const tree = git(run.repo, ["rev-parse", "HEAD^{tree}"]);
		const raw = [
			`tree ${tree}`,
			`parent ${"f".repeat(40)}`,
			"author Fixture <fixture@example.invalid> 1700000000 +0000",
			"committer Fixture <fixture@example.invalid> 1700000000 +0000",
			"",
			"unrelated incomplete branch",
			"",
		].join("\n");
		const args = ["hash-object", "-t", "commit", "-w", "--stdin"];
		const unrelated = git(run.repo, args, { input: raw });
		assert.equal(git(remote, args, { input: raw }), unrelated);
		git(remote, ["update-ref", "refs/heads/topic", unrelated]);
		git(run.repo, ["update-ref", "refs/remotes/origin/topic", unrelated]);
		const result = run.command([], { HOBO_SIGNOFF_TEST_GH_HEAD: unrelated });
		assert.notEqual(result.status, 0);
		assert.match(result.stderr, unprovedHeadMessage());
		assert.equal(existsSync(run.calls), false);
	});
});
