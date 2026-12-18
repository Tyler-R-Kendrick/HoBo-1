import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createPublicKey, generateKeyPairSync } from "node:crypto";
import {
	chmodSync,
	existsSync,
	mkdirSync,
	readdirSync,
	readFileSync,
	statSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { devNull } from "node:os";
import { delimiter, join } from "node:path";
import { describe, it } from "node:test";
import {
	ATTESTATION_BRANCH,
	ATTESTATION_PREDICATE_TYPE,
	ATTESTORS_PATH,
	keyIdOf,
	parseAttestors,
	parseEnvelope,
	publicKeyFrom,
	signStatement,
} from "../ci/attestation.mts";
import {
	AttestError,
	assertKeyApart,
	detachHeadAt,
	ensureAttestorKey,
	git,
	gitEnvironment,
	OUTPUT_DIRECTORY,
	PUBLISH_ATTEMPTS,
	parseCommandFile,
	publishAttestation,
	resolveRunTarget,
	runAttestedJobs,
	scrubRemote,
	stepEnvironment,
	trustEntryFor,
	verifyLocally,
	verifyRecord,
} from "../ci/local-attest.mts";
import {
	buildPlan,
	commit,
	directory,
	IDENTITY,
	passingPlan,
	planOf,
	repository,
	runIn,
	script,
	TEST_TOOLS,
} from "./support/local-attest-fixtures.ts";

describe("git commands", () => {
	it("act on the repository in their own directory, whatever a hook has set", () => {
		// Git runs a pre-commit hook with GIT_DIR and GIT_INDEX_FILE set. A test
		// started from that hook must not commit into the repository being
		// committed to, nor read or replace its index.
		const outer = repository({ "outer.txt": "outer\n" });
		const outerHead = git(outer, ["rev-parse", "HEAD"]);
		const outerIndex = readFileSync(join(outer, ".git", "index"));
		const saved = new Map(
			["GIT_DIR", "GIT_INDEX_FILE", "GIT_WORK_TREE"].map((name) => [
				name,
				process.env[name],
			]),
		);
		process.env.GIT_DIR = join(outer, ".git");
		process.env.GIT_INDEX_FILE = join(outer, ".git", "index");
		process.env.GIT_WORK_TREE = outer;
		try {
			const inner = repository({ "inner.txt": "inner\n" });
			commit(inner, { "more.txt": "more\n" });
			assert.equal(git(inner, ["rev-list", "--count", "HEAD"]), "2");
			assert.equal(git(inner, ["show", "HEAD:more.txt"]), "more");
		} finally {
			for (const [name, value] of saved)
				if (value === undefined) delete process.env[name];
				else process.env[name] = value;
		}
		assert.equal(git(outer, ["rev-parse", "HEAD"]), outerHead);
		assert.deepEqual(readFileSync(join(outer, ".git", "index")), outerIndex);
		assert.equal(git(outer, ["status", "--porcelain"]), "");
	});

	it("disables caller-supplied replacement and graft overrides", () => {
		const environment = gitEnvironment({
			GIT_NO_REPLACE_OBJECTS: "0",
			GIT_GRAFT_FILE: "/tmp/untrusted-grafts",
			GIT_REPLACE_REF_BASE: "refs/other/",
		});
		assert.equal(environment.GIT_NO_REPLACE_OBJECTS, "1");
		assert.equal(environment.GIT_GRAFT_FILE, devNull);
		assert.equal(environment.GIT_REPLACE_REF_BASE, undefined);
	});
});

describe("the attestor key", () => {
	it("is created once, in a private directory and a private file", () => {
		const path = join(directory("keys"), "nested", "ed25519.pem");
		const first = ensureAttestorKey(path);
		assert.equal(first.created, true);
		assert.equal(statSync(path).mode & 0o777, 0o600);
		assert.equal(statSync(join(path, "..")).mode & 0o777, 0o700);
		const second = ensureAttestorKey(path);
		assert.equal(second.created, false);
		assert.equal(
			keyIdOf(createPublicKey(second.privateKey)),
			keyIdOf(createPublicKey(first.privateKey)),
		);
	});

	it("is refused when others can read it", () => {
		const path = join(directory("keys"), "ed25519.pem");
		ensureAttestorKey(path);
		chmodSync(path, 0o644);
		assert.throws(() => ensureAttestorKey(path), AttestError);
	});

	it("does not change permissions on an existing non-private parent", () => {
		const parent = directory("public-key-parent");
		chmodSync(parent, 0o755);
		const path = join(parent, "ed25519.pem");
		assert.throws(() => ensureAttestorKey(path), /not a private directory/u);
		assert.equal(statSync(parent).mode & 0o777, 0o755);
		assert.equal(existsSync(path), false);
	});

	it("rejects keys inside the checkout or a shared tool directory through symlinks", () => {
		const checkout = directory("key-checkout");
		const outside = directory("key-outside");
		const cache = directory("key-cache");
		const checkoutLink = join(outside, "checkout-link");
		const cacheLink = join(outside, "cache-link");
		symlinkSync(checkout, checkoutLink, "dir");
		symlinkSync(cache, cacheLink, "dir");
		assert.throws(
			() => assertKeyApart(join(checkoutLink, "new", "key.pem"), checkout, {}),
			/inside/u,
		);
		assert.throws(
			() =>
				assertKeyApart(join(cacheLink, "new", "key.pem"), checkout, {
					XDG_CACHE_HOME: cache,
				}),
			/inside/u,
		);
		// A similarly named sibling is not inside the checkout.
		assert.doesNotThrow(() =>
			assertKeyApart(join(`${checkout}-sibling`, "key.pem"), checkout, {}),
		);
	});

	it("rejects keys inside explicitly configured tool directories", () => {
		const checkout = directory("key-configured-checkout");
		const shared = directory("key-configured-cache");
		for (const name of [
			"CARGO_HOME",
			"RUSTUP_HOME",
			"PNPM_HOME",
			"COREPACK_HOME",
			"GOCACHE",
			"GOMODCACHE",
			"TURBO_CACHE_DIR",
			"MISE_DATA_DIR",
			"npm_config_cache",
			"npm_config_store_dir",
			"TMPDIR",
		]) {
			assert.throws(
				() =>
					assertKeyApart(join(shared, "key.pem"), checkout, { [name]: shared }),
				/signing key is inside/u,
				name,
			);
		}
		assert.throws(
			() =>
				assertKeyApart(join(shared, "key.pem"), checkout, {
					GOPATH: [checkout, shared].join(delimiter),
				}),
			/signing key is inside/u,
		);
	});

	it("resolves relative tool paths from the job directory", () => {
		const parent = directory("relative-tool-path");
		const checkout = join(parent, "repo");
		const shared = join(parent, "cache");
		mkdirSync(checkout);
		mkdirSync(shared);
		assert.throws(
			() =>
				assertKeyApart(join(shared, "key.pem"), checkout, {
					CARGO_HOME: "../cache",
				}),
			/signing key is inside/u,
		);
	});

	it("rejects an unsafe key path before creating its directory", () => {
		const repo = repository({ "tracked.txt": "fixture\n" });
		const path = join(repo, "new-keys", "ed25519.pem");
		const run = spawnSync(
			process.execPath,
			["--experimental-strip-types", "--no-warnings", script, "init-key"],
			{
				cwd: repo,
				encoding: "utf8",
				env: { ...process.env, HOBO_CI_ATTESTOR_KEY: path },
			},
		);
		assert.notEqual(run.status, 0);
		assert.match(run.stderr, /inside .*keep it elsewhere/u);
		assert.equal(existsSync(join(repo, "new-keys")), false);
	});

	it("checks the run key path before creating a key", () => {
		const repo = repository({ "scripts/ci/attested-jobs.json": '{"jobs":[]}' });
		git(repo, ["branch", "base"]);
		commit(repo, { "change.txt": "changed" });
		const path = join(repo, "new-keys", "ed25519.pem");
		const run = spawnSync(
			process.execPath,
			[
				"--experimental-strip-types",
				"--no-warnings",
				script,
				"run",
				"--base=base",
				"--no-fetch",
			],
			{
				cwd: repo,
				encoding: "utf8",
				env: { ...process.env, HOBO_CI_ATTESTOR_KEY: path },
			},
		);
		assert.notEqual(run.status, 0);
		assert.match(run.stderr, /inside .*keep it elsewhere/u);
		assert.equal(existsSync(join(repo, "new-keys")), false);
	});

	it("gives a trust entry that is its own id, expires, and holds only the public key", () => {
		const { privateKey } = generateKeyPairSync("ed25519");
		const now = Date.parse("2026-11-11T00:00:00Z");
		const entry = trustEntryFor(privateKey, {
			nowMs: now,
			days: 30,
			note: "a test machine",
		});
		assert.deepEqual(parseAttestors(JSON.stringify([entry])), [entry]);
		assert.equal(entry.id, keyIdOf(publicKeyFrom(entry.publicKey)));
		assert.equal(entry.expiresAt, "2026-12-11T00:00:00.000Z");
		const secret = privateKey
			.export({ type: "pkcs8", format: "der" })
			.toString("base64");
		assert.ok(!JSON.stringify(entry).includes(secret.slice(-40)));
	});

	it("prints only the public entry from init-key, and never the private key", () => {
		const path = join(directory("keys"), "ed25519.pem");
		const sharedTemp = directory("init-key-temp");
		const run = spawnSync(
			process.execPath,
			[
				"--experimental-strip-types",
				"--no-warnings",
				script,
				"init-key",
				"--days=7",
				"--note=from a test",
			],
			{
				encoding: "utf8",
				env: { ...process.env, TMPDIR: sharedTemp, HOBO_CI_ATTESTOR_KEY: path },
			},
		);
		assert.equal(run.status, 0, run.stderr);
		assert.equal(run.stderr, "");
		const entry = parseAttestors(`[${run.stdout}]`)[0];
		assert.equal(entry?.note, "from a test");
		assert.deepEqual(Object.keys(JSON.parse(run.stdout)).sort(), [
			"expiresAt",
			"id",
			"note",
			"publicKey",
		]);
		const pem = readFileSync(path, "utf8");
		const body = pem.split("\n").filter((line) => !line.startsWith("-----"));
		assert.ok(body.join("").length > 0);
		assert.ok(!run.stdout.includes(body.join("")));
		assert.doesNotMatch(run.stdout, /PRIVATE KEY/u);
	});
});

describe("what a run tests", () => {
	it("refuses a dirty tree", () => {
		const repo = repository({ "a.txt": "a\n" });
		git(repo, ["branch", "base"]);
		commit(repo, { "b.txt": "b\n" });
		writeFileSync(join(repo, "untracked.txt"), "x\n");
		assert.throws(
			() => resolveRunTarget({ cwd: repo, baseRef: "base" }),
			/working tree is not clean[\s\S]*untracked\.txt/u,
		);
	});

	it("refuses a head that does not contain the base tip, and says how to fix it", () => {
		const repo = repository({ "a.txt": "a\n" });
		git(repo, ["checkout", "--quiet", "-b", "feature"]);
		commit(repo, { "feature.txt": "f\n" });
		git(repo, ["checkout", "--quiet", "main"]);
		commit(repo, { "main.txt": "m\n" });
		git(repo, ["checkout", "--quiet", "feature"]);
		assert.throws(
			() => resolveRunTarget({ cwd: repo, baseRef: "main" }),
			/does not contain the tip of main[\s\S]*git merge main[\s\S]*git rebase main/u,
		);
		// Once the base is merged in, the merge GitHub tests has the head's tree.
		git(repo, [...IDENTITY, "merge", "--quiet", "--no-edit", "main"]);
		const target = resolveRunTarget({ cwd: repo, baseRef: "main" });
		assert.equal(target.tree, git(repo, ["rev-parse", "HEAD^{tree}"]));
		assert.equal(target.baseTree, git(repo, ["rev-parse", "main^{tree}"]));
	});

	it("refuses the base itself and a base that is not a commit", () => {
		const repo = repository({ "a.txt": "a\n" });
		assert.throws(
			() => resolveRunTarget({ cwd: repo, baseRef: "main" }),
			/nothing to attest/u,
		);
		assert.throws(
			() => resolveRunTarget({ cwd: repo, baseRef: "origin/none" }),
			/not a commit here/u,
		);
	});

	it("builds the merge commit GitHub would test: base first, head second, the head's tree", () => {
		const repo = repository({ "a.txt": "a\n" });
		git(repo, ["branch", "base"]);
		const head = commit(repo, { "b.txt": "b\n" });
		const target = resolveRunTarget({ cwd: repo, baseRef: "base" });
		assert.equal(
			git(repo, ["rev-parse", `${target.mergeCommit}^1`]),
			git(repo, ["rev-parse", "base"]),
		);
		assert.equal(git(repo, ["rev-parse", `${target.mergeCommit}^2`]), head);
		assert.equal(
			git(repo, ["rev-parse", `${target.mergeCommit}^{tree}`]),
			target.tree,
		);
		assert.equal(target.baseBranch, "base");
		assert.equal(git(repo, ["rev-parse", "HEAD"]), head);
	});

	it("moves HEAD to that commit and back without touching the branch, the index or the files", () => {
		const repo = repository({ "a.txt": "a\n" });
		git(repo, ["branch", "base"]);
		const head = commit(repo, { "b.txt": "b\n" });
		const target = resolveRunTarget({ cwd: repo, baseRef: "base" });
		const restore = detachHeadAt(repo, target.mergeCommit);
		assert.equal(git(repo, ["rev-parse", "HEAD"]), target.mergeCommit);
		assert.equal(git(repo, ["rev-parse", "main"]), head);
		assert.equal(git(repo, ["status", "--porcelain"]), "");
		restore();
		restore();
		assert.equal(git(repo, ["symbolic-ref", "HEAD"]), "refs/heads/main");
		assert.equal(git(repo, ["rev-parse", "HEAD"]), head);
		// A checkout that was already detached goes back to its commit.
		git(repo, ["checkout", "--quiet", "--detach"]);
		detachHeadAt(repo, target.mergeCommit)();
		assert.equal(git(repo, ["rev-parse", "HEAD"]), head);
		assert.throws(() => git(repo, ["symbolic-ref", "--quiet", "HEAD"]));
	});
});

describe("step command files", () => {
	it("reads name=value lines and delimited blocks", () => {
		assert.deepEqual(
			parseCommandFile(
				"run=true\nbase=abc=def\nbody<<EOF\none\ntwo\nEOF\nlast=\n",
			),
			{ run: "true", base: "abc=def", body: "one\ntwo", last: "" },
		);
		assert.deepEqual(parseCommandFile(""), {});
	});
});

describe("a local run", () => {
	it("runs all scripts shards and refuses to sign when one fails", async () => {
		const job = (failure: boolean) => ({
			id: "scripts-tests",
			matrix: "${{ fromJSON('[0,1,2,3]') }}",
			steps: [
				{
					local: "run",
					env: {
						SHARD: "${{ strategy.job-index }}",
						TOTAL: "${{ strategy.job-total }}",
					},
					run: failure
						? 'test "$SHARD" != 2; echo "$SHARD/$TOTAL" >> "$RECORD"'
						: 'echo "$SHARD/$TOTAL" >> "$RECORD"',
				},
			],
		});
		const passed = await runIn([job(false)], ["pull_request"]);
		const outcome = await passed.outcome;
		assert.deepEqual(passed.lines(), ["0/4", "1/4", "2/4", "3/4"]);
		assert.deepEqual(outcome.envelope.statement.results[0]?.eventChecks, {
			pull_request: 4,
		});
		const failed = await runIn([job(true)], ["pull_request"]);
		await assert.rejects(failed.outcome, /scripts-tests.*failed/u);
		assert.deepEqual(failed.lines(), ["0/4", "1/4"]);
		assert.equal(
			existsSync(
				join(failed.repo, OUTPUT_DIRECTORY, `${failed.target.tree}.json`),
			),
			false,
		);
	});

	it("refuses caller-supplied target commits or merge parents that differ from the signed tree", async () => {
		const run = await runIn(
			[{ id: "ci-guard", steps: [{ run: "true", local: "run" }] }],
			["pull_request"],
		);
		const outcome = await run.outcome;
		const original = readFileSync(outcome.file, "utf8");
		const reversed = git(run.repo, [
			...IDENTITY,
			"commit-tree",
			run.target.tree,
			"-p",
			run.target.head,
			"-p",
			run.target.base,
			"-m",
			"reversed test parents",
		]);
		for (const changes of [
			{ head: run.target.base },
			{ base: run.target.head },
			{ tree: run.target.baseTree },
			{ baseTree: run.target.tree },
			{ mergeCommit: reversed },
		]) {
			await assert.rejects(
				runAttestedJobs({
					target: { ...run.target, ...changes },
					plan: buildPlan(
						[{ id: "ci-guard", steps: [{ run: "true", local: "run" }] }],
						"unused",
					),
					events: ["pull_request"],
					skipJobs: [],
					privateKey: run.privateKey,
					engineVersion: () => "29.0.0-test",
					toolVersions: () => ({ ...TEST_TOOLS }),
				}),
				/run target is inconsistent/u,
			);
		}
		assert.equal(readFileSync(outcome.file, "utf8"), original);
	});

	it("omits the coupled PR jobs without a container engine after skipping reports", async () => {
		const run = await runIn(
			[
				{
					id: "pr_gate_validation",
					steps: [{ name: "Validation", run: "true", local: "run" }],
				},
				{
					id: "workspace_tests",
					steps: [{ name: "Workspace", run: "true", local: "run" }],
				},
				{
					id: "pr_affected",
					steps: [{ name: "Affected", run: "true", local: "run" }],
				},
				{
					id: "ci-guard",
					steps: [{ name: "Independent guard", run: "true", local: "run" }],
				},
			],
			["pull_request"],
			[],
			false,
			{},
		);
		const { envelope, notAttested } = await run.outcome;
		assert.deepEqual(envelope.statement.jobs, ["ci-guard"]);
		for (const id of ["pr_gate_validation", "workspace_tests", "pr_affected"]) {
			assert.ok(notAttested[id], `${id} must be omitted`);
		}
	});

	it("keeps undeclared Git graph variables out of workflow steps", async () => {
		const run = await runIn(
			[
				{
					id: "ci-guard",
					steps: [
						{
							local: "run",
							run: 'if [ -z "${GIT_GRAFT_FILE+x}${GIT_NO_REPLACE_OBJECTS+x}${GIT_REPLACE_REF_BASE+x}" ]; then echo normal >> "$RECORD"; else echo changed >> "$RECORD"; fi',
						},
					],
				},
			],
			["pull_request"],
			[],
			false,
			{
				env: {
					GIT_GRAFT_FILE: "/tmp/untrusted-grafts",
					GIT_NO_REPLACE_OBJECTS: "0",
					GIT_REPLACE_REF_BASE: "refs/other/",
				},
			},
		);
		await run.outcome;
		assert.deepEqual(run.lines(), ["normal"]);
	});

	it("honors safe Git graph variables explicitly declared by a workflow", async () => {
		const run = await runIn(
			[
				{
					id: "ci-guard",
					env: { GIT_NO_REPLACE_OBJECTS: "1", GIT_GRAFT_FILE: devNull },
					steps: [
						{
							local: "run",
							run: 'echo "$GIT_NO_REPLACE_OBJECTS:$GIT_GRAFT_FILE" >> "$RECORD"',
						},
					],
				},
			],
			["pull_request"],
		);
		await run.outcome;
		assert.deepEqual(run.lines(), [`1:${devNull}`]);
	});

	it("refuses a workflow that declares different Git graph semantics", async () => {
		const run = await runIn(
			[
				{
					id: "ci-guard",
					env: {
						GIT_NO_REPLACE_OBJECTS: "0",
						GIT_GRAFT_FILE: "/tmp/untrusted-grafts",
					},
					steps: [
						{
							local: "run",
							run: 'printf "%s:%s\\n" "$GIT_NO_REPLACE_OBJECTS" "$GIT_GRAFT_FILE" >> "$RECORD"',
						},
					],
				},
			],
			["pull_request"],
		);
		await assert.rejects(
			run.outcome,
			/workflow changes Git object or graph semantics/u,
		);
	});

	it("refuses graph overrides exported for a later workflow step", async () => {
		const run = await runIn(
			[
				{
					id: "ci-guard",
					steps: [
						{
							local: "run",
							run: 'echo "GIT_NO_REPLACE_OBJECTS=0" >> "$GITHUB_ENV"',
						},
						{ local: "run", run: "echo should-not-run" },
					],
				},
			],
			["pull_request"],
		);
		await assert.rejects(
			run.outcome,
			/workflow changes Git object or graph semantics/u,
		);
	});

	it("does not sign when a job creates a replacement ref", async () => {
		const run = await runIn(
			[
				{
					id: "ci-guard",
					steps: [
						{
							local: "run",
							run: 'git update-ref "refs/replace/$(git rev-parse HEAD^2)" "$(git rev-parse HEAD^1)"',
						},
					],
				},
			],
			["pull_request"],
		);
		await assert.rejects(run.outcome, /replacement refs are present/u);
	});

	it("refuses a replacement ref before a later step can remove it", async () => {
		const run = await runIn(
			[
				{
					id: "ci-guard",
					steps: [
						{
							local: "run",
							run: 'echo first >> "$RECORD"; git update-ref "refs/replace/$(git rev-parse HEAD^2)" "$(git rev-parse HEAD^1)"',
						},
						{ local: "run", run: 'echo second >> "$RECORD"' },
					],
				},
			],
			["pull_request"],
		);
		await assert.rejects(run.outcome, /replacement refs are present/u);
		assert.deepEqual(run.lines(), ["first"]);
	});

	it("runs each job's commands for each event, signs them, and leaves the checkout as it was", async () => {
		const run = await runIn(passingPlan);
		const { envelope, file, notAttested } = await run.outcome;
		const { target } = run;
		const base = target.base;
		assert.deepEqual(run.lines(), [
			// Pull request: the steps see the merge commit GitHub would build.
			"install:pull_request",
			`parents:${base}:${run.head}:${base}:none`,
			// The same command still runs independently for each shard.
			"install:pull_request",
			`tests:pull_request:0/2:4:${base}`,
			"install:pull_request",
			`tests:pull_request:1/2:7:${base}`,
			`guard:${target.mergeCommit}`,
			// Merge group: the base arrives under the merge group's name.
			"install:merge_group",
			`parents:${base}:${run.head}:none:${base}`,
			"group-only",
			"install:merge_group",
			`tests:merge_group:0/2:4:${base}`,
			"install:merge_group",
			`tests:merge_group:1/2:7:${base}`,
		]);
		const { statement } = envelope;
		assert.equal(statement.predicateType, ATTESTATION_PREDICATE_TYPE);
		assert.equal(statement.tree, target.tree);
		assert.equal(statement.baseTree, target.baseTree);
		assert.deepEqual(statement.jobs, [
			"pr_gate_validation",
			"workspace_tests",
			"ci-guard",
		]);
		assert.deepEqual(statement.events, ["pull_request", "merge_group"]);
		assert.equal(statement.attestor, run.keyId);
		// Evidence is what was observed: the engine that answered, the tools that ran.
		assert.deepEqual(statement.environment, {
			platform: `${process.platform}-${process.arch}`,
			dockerEngine: true,
			tools: { ...TEST_TOOLS, docker: "29.0.0-test" },
		});
		// Each result says which events it ran for.
		assert.deepEqual(
			statement.results.map((result) => [result.id, result.events]),
			[
				["pr_gate_validation", ["pull_request", "merge_group"]],
				["workspace_tests", ["pull_request", "merge_group"]],
				["ci-guard", ["pull_request"]],
			],
		);
		assert.deepEqual(
			statement.results.map((result) => [result.id, result.commands]),
			[
				["pr_gate_validation", 7],
				["workspace_tests", 8],
				["ci-guard", 1],
			],
		);
		assert.deepEqual(Object.keys(notAttested), []);
		// The file on disk is the signed envelope, and it verifies against the
		// keys trusted at the base commit.
		assert.equal(file, join(run.repo, OUTPUT_DIRECTORY, `${target.tree}.json`));
		assert.deepEqual(parseEnvelope(readFileSync(file, "utf8")), envelope);
		for (const [event, expected] of [
			["pull_request", true],
			["merge_group", false],
		] as const)
			assert.equal(
				verifyLocally({
					cwd: run.repo,
					baseRef: "base",
					event,
					envelopeText: readFileSync(file, "utf8"),
					nowMs: Date.now(),
				}).attested,
				expected,
			);
		// Each job's log is kept and is what the digest is of.
		const log = readFileSync(
			join(run.repo, OUTPUT_DIRECTORY, target.tree, "pr_gate_validation.log"),
			"utf8",
		);
		assert.match(log, /allowed-failure/u);
		assert.match(log, /the workflow lets this step fail/u);
		assert.equal(git(run.repo, ["symbolic-ref", "HEAD"]), "refs/heads/main");
		assert.equal(git(run.repo, ["rev-parse", "HEAD"]), run.head);
		assert.equal(git(run.repo, ["status", "--porcelain"]), "");
	});

	it("covers only the events it was asked for, and such a record covers that event's jobs", async () => {
		const run = await runIn(passingPlan, ["merge_group"]);
		const { envelope, file, notAttested } = await run.outcome;
		assert.deepEqual(envelope.statement.events, ["merge_group"]);
		// ci-guard runs on pull requests only, so it did not run and is not listed.
		assert.deepEqual(envelope.statement.jobs, [
			"pr_gate_validation",
			"workspace_tests",
		]);
		assert.deepEqual(
			envelope.statement.results.map((result) => result.events),
			[["merge_group"], ["merge_group"]],
		);
		assert.deepEqual(Object.keys(notAttested), ["ci-guard"]);
		assert.match(notAttested["ci-guard"] ?? "", /does not run on the events/u);
		const verify = (event: string) =>
			verifyLocally({
				cwd: run.repo,
				baseRef: "base",
				event,
				envelopeText: readFileSync(file, "utf8"),
				nowMs: Date.now(),
			});
		assert.equal(verify("merge_group").attested, false);
		assert.equal(verify("pull_request").attested, false);
	});

	it("leaves the gate's jobs out together when one of them is left out", async () => {
		const run = await runIn(passingPlan, ["pull_request"], ["workspace_tests"]);
		const { envelope, notAttested } = await run.outcome;
		assert.deepEqual(envelope.statement.jobs, ["ci-guard"]);
		assert.equal(notAttested.workspace_tests, "left out with --skip-job");
		assert.match(
			notAttested.pr_gate_validation ?? "",
			/attested together, and workspace_tests is left out/u,
		);
		// A job that is left out is not run at all.
		assert.deepEqual(
			run.lines().map((line) => line.split(":")[0]),
			["guard"],
		);
	});

	it("does not sign for a job that needs a container engine when none answers", async () => {
		const run = await runIn(passingPlan, ["pull_request"], [], false, {});
		const { envelope, file, notAttested } = await run.outcome;
		// The workspace tests start containers; without an engine they would
		// skip those tests and still pass, so they are not run and not signed.
		assert.deepEqual(envelope.statement.jobs, ["ci-guard"]);
		assert.match(
			notAttested.workspace_tests ?? "",
			/start containers, and no Docker engine answers/u,
		);
		assert.match(notAttested.pr_gate_validation ?? "", /attested together/u);
		assert.ok(!run.lines().some((line) => line.startsWith("tests:")));
		// The record says no engine answered, and carries no engine version.
		assert.deepEqual(envelope.statement.environment, {
			platform: `${process.platform}-${process.arch}`,
			dockerEngine: false,
			tools: TEST_TOOLS,
		});
		assert.equal(
			verifyLocally({
				cwd: run.repo,
				baseRef: "base",
				event: "pull_request",
				envelopeText: readFileSync(file, "utf8"),
				nowMs: Date.now(),
			}).attested,
			true,
		);
	});

	it("signs nothing when no covered job is left to run", async () => {
		const run = await runIn(passingPlan, ["merge_group"], ["workspace_tests"]);
		await assert.rejects(run.outcome, /no covered job ran/u);
		assert.equal(git(run.repo, ["rev-parse", "HEAD"]), run.head);
	});

	it("does not sign an event for which every local step is skipped", async () => {
		const run = await runIn(
			planOf([
				{
					id: "ci-guard",
					steps: [{ run: "true", local: "skip", reason: "a skipped command" }],
				},
			]),
			["pull_request"],
		);
		await assert.rejects(run.outcome, /no covered job ran/u);
	});

	it("does not sign an event with an empty or all-skipped matrix shard", async () => {
		for (const matrix of [
			"${{ fromJSON('[]') }}",
			"${{ fromJSON('[1,2]') }}",
		]) {
			const run = await runIn(
				planOf([
					{
						id: "ci-guard",
						matrix,
						steps: [{ run: "true", if: "matrix.shard == 1", local: "run" }],
					},
				]),
				["pull_request"],
			);
			await assert.rejects(run.outcome, /no covered job ran/u);
		}
	});

	it("refuses a matrix that does not resolve to an array", async () => {
		const run = await runIn(
			planOf([
				{
					id: "ci-guard",
					matrix: "${{ fromJSON('{}') }}",
					steps: [{ run: "true", local: "run" }],
				},
			]),
			["pull_request"],
		);
		await assert.rejects(run.outcome, /matrix for ci-guard is not an array/u);
	});

	it("records command evidence only for the event whose steps ran", async () => {
		const run = await runIn(
			planOf([
				{
					id: "ci-guard",
					steps: [
						{
							run: "true",
							if: "github.event_name == 'pull_request'",
							local: "run",
						},
					],
				},
			]),
			["pull_request", "merge_group"],
		);
		const { envelope } = await run.outcome;
		assert.deepEqual(envelope.statement.results[0]?.events, ["pull_request"]);
		assert.deepEqual(envelope.statement.results[0]?.eventChecks, {
			pull_request: 1,
		});
	});

	it("applies an uncovered-output guard after another job runs the same command", async () => {
		const command = 'echo "image_ids=hobo-cli" >> "$GITHUB_OUTPUT"';
		const run = await runIn(
			planOf([
				{ id: "artifact-trust", steps: [{ run: command, local: "run" }] },
				{
					id: "ci-guard",
					uncoveredWhen: {
						step: "affected",
						output: "image_ids",
						reason: "an image is affected",
					},
					steps: [{ id: "affected", run: command, local: "run" }],
				},
			]),
			["pull_request"],
		);
		const { envelope, notAttested } = await run.outcome;
		assert.deepEqual(envelope.statement.jobs, ["artifact-trust"]);
		assert.match(notAttested["ci-guard"] ?? "", /image_ids: hobo-cli/u);
	});

	it("runs identical stateful commands separately and signs nothing if the second fails", async () => {
		const command =
			'if [ -e "$RUNNER_TEMP/marker" ]; then exit 1; else touch "$RUNNER_TEMP/marker"; fi';
		const run = await runIn(
			planOf([
				{
					id: "ci-guard",
					steps: [
						{ name: "first", run: command, local: "run" },
						{ name: "second", run: command, local: "run" },
					],
				},
			]),
			["pull_request"],
		);
		await assert.rejects(run.outcome, /ci-guard: "second" failed/u);
		assert.equal(
			existsSync(join(run.repo, OUTPUT_DIRECTORY, `${run.target.tree}.json`)),
			false,
		);
	});

	it("gives a step an allowlisted environment and a home of its own", async () => {
		const realHome = directory("real-home");
		const keyDirectory = join(realHome, ".config", "hobo", "ci-attestor");
		mkdirSync(keyDirectory, { recursive: true });
		writeFileSync(join(keyDirectory, "ed25519.pem"), "the signing key\n");
		writeFileSync(
			join(realHome, ".npmrc"),
			"//registry/:_authToken=npm-secret\n",
		);
		const credentials = {
			GITHUB_TOKEN: "leak-github-token",
			GH_TOKEN: "leak-gh-token",
			GITHUB_AZURE_PAT: "leak-pat",
			DOCKER_HUB_PAT: "leak-docker-pat",
			SUPABASE_ACCESS_TOKEN: "leak-supabase",
			AWS_SECRET_ACCESS_KEY: "leak-aws-secret",
			AWS_ACCESS_KEY_ID: "leak-aws-id",
			STRIPE_API_KEY: "leak-stripe",
			ARM_CLIENT_SECRET: "leak-arm",
			SUPABASE_DB_PASSWORD: "leak-db",
			NPM_TOKEN: "leak-npm",
			NODE_AUTH_TOKEN: "leak-node-auth",
			npm_config__authToken: "leak-npm-config",
			NPM_CONFIG_USERCONFIG: join(realHome, ".npmrc"),
			TURBO_TOKEN: "leak-turbo",
			MISE_GITHUB_TOKEN: "leak-mise",
			HOBO_CI_ATTESTOR_KEY: join(keyDirectory, "ed25519.pem"),
			GIT_ASKPASS: "/bin/leak-askpass",
			SOME_UNRELATED_SETTING: "leak-unrelated",
		};
		const run = await runIn(
			planOf([
				{
					id: "ci-guard",
					steps: [
						{
							name: "Look around",
							// A step that declares a variable gets it, as in a workflow.
							env: { GH_TOKEN: "declared-by-the-step" },
							run: [
								'env > "$RECORD"',
								'echo "key-through-home=$(cat "$HOME/.config/hobo/ci-attestor/ed25519.pem" 2>/dev/null || echo unreadable)" >> "$RECORD"',
								'echo "npmrc-through-home=$(cat "$HOME/.npmrc" 2>/dev/null || echo unreadable)" >> "$RECORD"',
							].join("\n"),
							local: "run",
						},
					],
				},
			]),
			["pull_request"],
			[],
			false,
			{
				engine: "29.0.0-test",
				env: {
					...credentials,
					HOME: realHome,
					// Unset here, whatever the machine running the test has, so
					// the caches are found under this test's own home.
					XDG_CACHE_HOME: undefined,
					XDG_DATA_HOME: undefined,
					XDG_STATE_HOME: undefined,
					npm_config_cache: undefined,
					TURBO_TEAM: "team-passes",
					LC_ALL: "C",
				},
			},
		);
		await run.outcome;
		const seen = new Map(
			run.lines().map((line): [string, string] => {
				const at = line.indexOf("=");
				return [line.slice(0, at), line.slice(at + 1)];
			}),
		);
		// Nothing that names a credential, and nothing unrelated, came through.
		const text = run.lines().join("\n");
		assert.doesNotMatch(text, /leak-/u);
		assert.doesNotMatch(text, /npm-secret|the signing key/u);
		for (const name of Object.keys(credentials))
			if (name !== "GH_TOKEN") assert.equal(seen.has(name), false, name);
		assert.equal(seen.get("GH_TOKEN"), "declared-by-the-step");
		// What a step needs did: a path, the CI shape, Turbo's settings.
		assert.equal(seen.get("PATH"), process.env.PATH);
		assert.equal(seen.get("CI"), "true");
		assert.equal(seen.get("GITHUB_EVENT_NAME"), "pull_request");
		assert.equal(seen.get("TURBO_TEAM"), "team-passes");
		assert.equal(seen.get("LC_ALL"), "C");
		assert.equal(seen.get("GIT_TERMINAL_PROMPT"), "0");
		// HOME is a scratch directory, not the home that holds the key, and the
		// tool caches are named outright so they keep working.
		const home = seen.get("HOME") ?? "";
		assert.notEqual(home, realHome);
		assert.ok(!home.startsWith(realHome));
		assert.equal(seen.get("XDG_CONFIG_HOME"), join(home, ".config"));
		assert.equal(seen.get("XDG_CACHE_HOME"), join(realHome, ".cache"));
		assert.equal(seen.get("XDG_DATA_HOME"), join(realHome, ".local", "share"));
		assert.equal(seen.get("npm_config_cache"), undefined);
		assert.equal(seen.get("key-through-home"), "unreadable");
		assert.equal(seen.get("npmrc-through-home"), "unreadable");
		// The scratch home is gone once the run is over.
		assert.equal(existsSync(home), false);
	});

	it("supplies event-specific GitHub identity for plugin builds", async () => {
		const run = await runIn(
			planOf([
				{
					id: "ci-guard",
					steps: [
						{
							run: 'echo "$GITHUB_EVENT_NAME $GITHUB_JOB $GITHUB_REF $GITHUB_REPOSITORY $GITHUB_RUN_ID $GITHUB_RUN_ATTEMPT $GITHUB_SHA $GITHUB_SERVER_URL" >> "$RECORD"',
							local: "run",
						},
					],
				},
			]),
			["pull_request", "merge_group"],
		);
		await run.outcome;
		const lines = run.lines();
		assert.equal(lines.length, 2);
		let sharedRunId = "";
		for (const [index, event] of ["pull_request", "merge_group"].entries()) {
			const [name, job, ref, repository, runId, attempt, sha, server] =
				lines[index]?.split(" ") ?? [];
			assert.equal(name, event);
			assert.equal(job, "ci-guard");
			assert.equal(
				ref,
				event === "pull_request"
					? "refs/pull/1/merge"
					: `refs/heads/gh-readonly-queue/${run.target.baseBranch}/pr-1-${run.target.base}`,
			);
			assert.equal(repository, "Hobo-Labs/HoBo");
			assert.match(runId ?? "", /^[0-9]+$/u);
			assert.equal(attempt, "1");
			assert.equal(sha, run.target.mergeCommit);
			assert.equal(server, "https://github.com");
			if (sharedRunId) assert.equal(runId, sharedRunId);
			sharedRunId = runId ?? "";
		}
	});

	it("signs nothing when a command fails, and still puts HEAD back", async () => {
		const run = await runIn(
			planOf([
				{
					id: "ci-guard",
					steps: [{ name: "Passes", run: "true", local: "run" }],
				},
				{
					id: "secret-scan",
					steps: [
						{
							name: "Finds a secret",
							run: "echo leaked; exit 1",
							local: "run",
						},
						{
							name: "Never reached",
							run: 'echo "reached" >> "$RECORD"',
							local: "run",
						},
					],
				},
			]),
		);
		await assert.rejects(run.outcome, /secret-scan: "Finds a secret" failed/u);
		assert.deepEqual(run.lines(), [""]);
		const out = join(run.repo, OUTPUT_DIRECTORY);
		assert.deepEqual(
			readdirSync(out).filter((name) => name.endsWith(".json")),
			[],
		);
		assert.match(
			readFileSync(join(out, run.target.tree, "secret-scan.log"), "utf8"),
			/leaked[\s\S]*exit 1/u,
		);
		assert.equal(git(run.repo, ["symbolic-ref", "HEAD"]), "refs/heads/main");
		assert.equal(git(run.repo, ["rev-parse", "HEAD"]), run.head);
	});

	it("removes an earlier record when a retry of the same tree fails", async () => {
		const run = await runIn(
			planOf([{ id: "ci-guard", steps: [{ run: "true", local: "run" }] }]),
			["pull_request"],
		);
		const { file } = await run.outcome;
		assert.equal(existsSync(file), true);
		await assert.rejects(
			runAttestedJobs({
				target: run.target,
				plan: buildPlan(
					planOf([
						{ id: "ci-guard", steps: [{ run: "exit 1", local: "run" }] },
					]),
					join(directory("retry"), "record"),
				),
				events: ["pull_request"],
				skipJobs: [],
				privateKey: run.privateKey,
				fresh: false,
				engineVersion: () => "29.0.0-test",
				toolVersions: () => ({ ...TEST_TOOLS }),
			}),
			/failed/u,
		);
		assert.equal(existsSync(file), false);
	});

	it("signs nothing when a command rewrites a tracked file", async () => {
		// A formatter that fixes a file in place would pass on content that is
		// not the committed tree.
		const run = await runIn(
			planOf([
				{
					id: "ci-guard",
					steps: [
						{
							name: "Fixes in place",
							run: "echo fixed >> change.txt",
							local: "run",
						},
					],
				},
			]),
		);
		await assert.rejects(
			run.outcome,
			/changed tracked files[\s\S]*Nothing was signed[\s\S]*change\.txt/u,
		);
		assert.deepEqual(
			readdirSync(join(run.repo, OUTPUT_DIRECTORY)).filter((name) =>
				name.endsWith(".json"),
			),
			[],
		);
		assert.equal(git(run.repo, ["rev-parse", "HEAD"]), run.head);
	});

	it("reports untracked files the commands left, and still signs", async () => {
		const run = await runIn(
			planOf([
				{
					id: "ci-guard",
					steps: [
						{ name: "Profile", run: "echo {} > profile.json", local: "run" },
					],
				},
			]),
		);
		const { envelope, leftBehind } = await run.outcome;
		assert.deepEqual(envelope.statement.jobs, ["ci-guard"]);
		assert.deepEqual(leftBehind, ["?? profile.json"]);
	});

	it("replays Turbo's cache unless asked for a fresh run", async () => {
		const plan = planOf([
			{
				id: "ci-guard",
				steps: [
					{
						name: "Force",
						run: 'echo "force:${TURBO_FORCE:-unset}" >> "$RECORD"',
						local: "run",
					},
				],
			},
		]);
		const cached = await runIn(plan, ["pull_request"]);
		await cached.outcome;
		assert.deepEqual(cached.lines(), ["force:unset"]);
		const fresh = await runIn(plan, ["pull_request"], [], true);
		await fresh.outcome;
		assert.deepEqual(fresh.lines(), ["force:true"]);
	});

	it("stops on an expression it cannot give a value, rather than guess", async () => {
		const run = await runIn(
			planOf([
				{
					id: "ci-guard",
					steps: [
						{ name: "Unknown", run: "echo ${{ github.actor }}", local: "run" },
					],
				},
			]),
		);
		await assert.rejects(
			run.outcome,
			/github\.actor has no value in a local run/u,
		);
		assert.equal(git(run.repo, ["rev-parse", "HEAD"]), run.head);
	});
});

describe("the environment a step starts from", () => {
	const home = "/scratch/home";
	const machine = {
		HOME: "/home/dev",
		PATH: "/usr/bin",
		TERM: "xterm",
		HTTPS_PROXY: "http://proxy:8080",
		SSL_CERT_FILE: "/etc/ca.pem",
		NODE_OPTIONS: "--use-openssl-ca",
		PLAYWRIGHT_BROWSERS_PATH: "/opt/pw-browsers",
		TURBO_TEAM: "team",
		TURBO_CACHE_DIR: "/cache/turbo",
		MISE_EXPERIMENTAL: "1",
		TESTCONTAINERS_RYUK_DISABLED: "true",
		LC_ALL: "C",
	};

	it("passes what a step needs", () => {
		assert.deepEqual(stepEnvironment(machine, home), {
			...machine,
			HOME: home,
			XDG_CONFIG_HOME: "/scratch/home/.config",
			XDG_CACHE_HOME: "/home/dev/.cache",
			XDG_DATA_HOME: "/home/dev/.local/share",
			XDG_STATE_HOME: "/home/dev/.local/state",
			GIT_TERMINAL_PROMPT: "0",
		});
	});

	it("drops everything else, and every name that says it holds a credential", () => {
		const dropped = {
			GITHUB_TOKEN: "x",
			GH_TOKEN: "x",
			GITHUB_AZURE_PAT: "x",
			DOCKER_HUB_PAT: "x",
			NPM_TOKEN: "x",
			NODE_AUTH_TOKEN: "x",
			npm_config__authToken: "x",
			NPM_CONFIG_USERCONFIG: "/home/dev/.npmrc",
			AWS_ACCESS_KEY_ID: "x",
			AWS_SECRET_ACCESS_KEY: "x",
			STRIPE_API_KEY: "x",
			SUPABASE_SERVICE_ROLE_KEY: "x",
			SUPABASE_DB_PASSWORD: "x",
			ARM_CLIENT_SECRET: "x",
			HOBO_CI_ATTESTOR_KEY: "/home/dev/key.pem",
			HOBO_TEST_POSTGRES_URL: "postgres://u:p@h/db",
			GIT_ASKPASS: "/bin/askpass",
			GIT_NO_REPLACE_OBJECTS: "0",
			GIT_GRAFT_FILE: "/tmp/untrusted-grafts",
			GIT_REPLACE_REF_BASE: "refs/other/",
			GIT_CONFIG_COUNT: "1",
			GIT_CONFIG_KEY_0: "credential.helper",
			GIT_CONFIG_VALUE_0: "store",
			XDG_CONFIG_HOME: "/home/dev/.config",
			CLAUDECODE: "true",
			ANYTHING_ELSE: "x",
			// An allowed prefix does not excuse a credential.
			TURBO_TOKEN: "x",
			TURBO_REMOTE_CACHE_SIGNATURE_KEY: "x",
			MISE_GITHUB_TOKEN: "x",
			TESTCONTAINERS_HUB_PASSWORD: "x",
		};
		const environment = stepEnvironment({ ...machine, ...dropped }, home);
		for (const name of Object.keys(dropped))
			if (name !== "XDG_CONFIG_HOME")
				assert.equal(name in environment, false, name);
		assert.equal(environment.XDG_CONFIG_HOME, "/scratch/home/.config");
	});

	it("keeps explicit tool directories the machine already names", () => {
		const environment = stepEnvironment(
			{
				...machine,
				XDG_CACHE_HOME: "/big/cache",
				CARGO_HOME: "/opt/cargo",
				PNPM_HOME: "/opt/pnpm",
				npm_config_cache: "/opt/npm-cache",
				npm_config_store_dir: "/opt/pnpm-store",
			},
			home,
		);
		assert.equal(environment.XDG_CACHE_HOME, "/big/cache");
		assert.equal(environment.CARGO_HOME, "/opt/cargo");
		assert.equal(environment.PNPM_HOME, "/opt/pnpm");
		assert.equal(environment.npm_config_cache, "/opt/npm-cache");
		assert.equal(environment.npm_config_store_dir, "/opt/pnpm-store");
	});

	it("refuses a signing key kept where the commands under test are pointed", () => {
		const env = { HOME: "/home/dev" };
		assert.doesNotThrow(() =>
			assertKeyApart(
				"/home/dev/.config/hobo/ci-attestor/ed25519.pem",
				"/work/repo",
				env,
			),
		);
		for (const path of [
			"/work/repo/.hobo/key.pem",
			"/work/repo/key.pem",
			"/home/dev/.cache/key.pem",
			"/home/dev/.local/share/hobo/key.pem",
			"/home/dev/.local/state/key.pem",
		])
			assert.throws(
				() => assertKeyApart(path, "/work/repo", env),
				/signing key is inside/u,
				path,
			);
	});
});

describe("the secret scan and histories that end in the same tree", () => {
	it("is still run for a history that adds a secret and reverts it", async () => {
		// Attest tree T, reached by one clean commit.
		const run = await runIn(
			planOf([
				{
					id: "ci-guard",
					steps: [{ name: "Guard", run: "true", local: "run" }],
				},
				{
					id: "secret-scan",
					steps: [{ name: "Scan", run: "true", local: "run" }],
				},
			]),
			["pull_request"],
		);
		const { file } = await run.outcome;
		const envelopeText = readFileSync(file, "utf8");
		const verify = () =>
			verifyLocally({
				cwd: run.repo,
				baseRef: "base",
				event: "pull_request",
				envelopeText,
				nowMs: Date.now(),
			});
		assert.deepEqual(verify(), {
			attested: true,
			jobs: ["ci-guard", "secret-scan"],
			attestor: run.keyId,
		});
		// Another history from the same base: a secret is committed, then
		// removed. The tip's tree is T again, and the secret is in the history.
		const tree = git(run.repo, ["rev-parse", "HEAD^{tree}"]);
		git(run.repo, ["checkout", "--quiet", "-b", "leaky", "base"]);
		commit(run.repo, { "change.txt": "changed\n", "secret.txt": "a secret\n" });
		git(run.repo, ["rm", "--quiet", "secret.txt"]);
		git(run.repo, [
			...IDENTITY,
			"commit",
			"--quiet",
			"-m",
			"remove the secret",
		]);
		assert.equal(git(run.repo, ["rev-parse", "HEAD^{tree}"]), tree);
		assert.notEqual(git(run.repo, ["rev-parse", "HEAD"]), run.head);
		// Same tree, same base: the tree-bound job is covered. The scan is not.
		assert.deepEqual(verify(), {
			attested: true,
			jobs: ["ci-guard"],
			attestor: run.keyId,
		});
	});
});

describe("publishing an attestation", () => {
	const { privateKey } = generateKeyPairSync("ed25519");
	const trusted = trustEntryFor(privateKey, {
		nowMs: Date.now(),
		days: 1,
		note: "made by a test",
	});
	type Base = Readonly<{ base: string; baseTree: string }>;
	const envelopeFor = (tree: string, at: Base, signer = privateKey) =>
		`${JSON.stringify(
			signStatement(
				{
					predicateType: ATTESTATION_PREDICATE_TYPE,
					tree,
					baseTree: at.baseTree,
					head: "c".repeat(40),
					base: at.base,
					jobs: ["ci-guard"],
					events: ["pull_request"],
					startedAt: "2026-11-11T11:00:00.000Z",
					finishedAt: "2026-11-11T11:30:00.000Z",
					attestor: keyIdOf(createPublicKey(signer)),
					environment: {
						platform: "linux-x64",
						dockerEngine: false,
						tools: { node: "v24.0.0", pnpm: "10.0.0", turbo: "2.0.0" },
					},
					results: [
						{
							id: "ci-guard",
							status: "passed",
							events: ["pull_request"],
							commands: 1,
							durationMs: 1,
							logDigest: `sha256:${"f".repeat(64)}`,
						},
					],
				},
				signer,
			),
			null,
			"\t",
		)}\n`;

	/**
	 * A remote and two checkouts of one history whose base commit trusts the
	 * test key: a record is published only if that base would accept it.
	 */
	function remoteAndClones() {
		const remote = directory("remote.git");
		git(remote, ["init", "--quiet", "--bare", "--initial-branch=main"]);
		const seed = repository({
			"a.txt": "a\n",
			[ATTESTORS_PATH]: JSON.stringify([trusted]),
		});
		const clone = () => {
			const repo = directory("clone");
			git(repo, ["clone", "--quiet", seed, "."]);
			git(repo, ["remote", "set-url", "origin", remote]);
			return repo;
		};
		const at: Base = {
			base: git(seed, ["rev-parse", "HEAD"]),
			baseTree: git(seed, ["rev-parse", "HEAD^{tree}"]),
		};
		return { remote, one: clone(), two: clone(), at };
	}

	const published = (remote: string) =>
		git(remote, ["ls-tree", "-r", "--name-only", ATTESTATION_BRANCH]).split(
			"\n",
		);

	it("creates the orphan branch with one file, without touching the checkout", () => {
		const { remote, one, at } = remoteAndClones();
		const tree = "1".repeat(40);
		const before = {
			head: git(one, ["rev-parse", "HEAD"]),
			branch: git(one, ["symbolic-ref", "HEAD"]),
			index: readFileSync(join(one, ".git", "index")),
			refs: git(one, ["for-each-ref"]),
		};
		const result = publishAttestation({
			cwd: one,
			remote: "origin",
			envelopeText: envelopeFor(tree, at),
		});
		assert.equal(result.path, `attestations/${tree}.json`);
		assert.equal(result.attempts, 1);
		assert.equal(result.unchanged, false);
		assert.deepEqual(published(remote), [`attestations/${tree}.json`]);
		assert.equal(
			git(remote, ["show", `${ATTESTATION_BRANCH}:attestations/${tree}.json`]),
			envelopeFor(tree, at).trim(),
		);
		// An orphan: its history shares nothing with the code.
		assert.equal(git(remote, ["rev-list", "--count", ATTESTATION_BRANCH]), "1");
		assert.equal(git(one, ["rev-parse", "HEAD"]), before.head);
		assert.equal(git(one, ["symbolic-ref", "HEAD"]), before.branch);
		assert.deepEqual(readFileSync(join(one, ".git", "index")), before.index);
		assert.equal(git(one, ["for-each-ref"]), before.refs);
		assert.equal(git(one, ["status", "--porcelain"]), "");
		assert.equal(existsSync(join(one, ".git", "FETCH_HEAD")), false);
		assert.equal(existsSync(join(one, "attestations")), false);
	});

	it("adds to the branch from another checkout and keeps what was there", () => {
		const { remote, one, two, at } = remoteAndClones();
		publishAttestation({
			cwd: one,
			remote: "origin",
			envelopeText: envelopeFor("1".repeat(40), at),
		});
		const second = publishAttestation({
			cwd: two,
			remote: "origin",
			envelopeText: envelopeFor("2".repeat(40), at),
		});
		assert.equal(second.attempts, 1);
		assert.deepEqual(published(remote), [
			`attestations/${"1".repeat(40)}.json`,
			`attestations/${"2".repeat(40)}.json`,
		]);
		assert.equal(git(remote, ["rev-list", "--count", ATTESTATION_BRANCH]), "2");
	});

	it("says so, and pushes nothing, when the same attestation is already there", () => {
		const { remote, one, two, at } = remoteAndClones();
		const text = envelopeFor("1".repeat(40), at);
		const first = publishAttestation({
			cwd: one,
			remote: "origin",
			envelopeText: text,
		});
		const again = publishAttestation({
			cwd: two,
			remote: "origin",
			envelopeText: text,
		});
		assert.equal(again.unchanged, true);
		assert.equal(again.commit, first.commit);
		assert.equal(git(remote, ["rev-list", "--count", ATTESTATION_BRANCH]), "1");
	});

	it("rebuilds on the new tip and retries when someone else publishes first", () => {
		for (const existing of [false, true]) {
			const { remote, one, two, at } = remoteAndClones();
			if (existing)
				publishAttestation({
					cwd: two,
					remote: "origin",
					envelopeText: envelopeFor("0".repeat(40), at),
				});
			const attempts: number[] = [];
			const result = publishAttestation({
				cwd: one,
				remote: "origin",
				envelopeText: envelopeFor("1".repeat(40), at),
				beforePush: (attempt) => {
					attempts.push(attempt);
					// Between building the commit and pushing it, another machine wins.
					if (attempt === 1)
						publishAttestation({
							cwd: two,
							remote: "origin",
							envelopeText: envelopeFor("2".repeat(40), at),
						});
				},
			});
			assert.deepEqual(attempts, [1, 2], `existing=${existing}`);
			assert.equal(result.attempts, 2);
			assert.deepEqual(published(remote), [
				...(existing ? [`attestations/${"0".repeat(40)}.json`] : []),
				`attestations/${"1".repeat(40)}.json`,
				`attestations/${"2".repeat(40)}.json`,
			]);
			// Nothing was overwritten: the other machine's commit is an ancestor.
			assert.equal(
				git(remote, ["rev-list", "--count", ATTESTATION_BRANCH]),
				existing ? "3" : "2",
			);
		}
	});

	it("gives up after a bounded number of lost races", () => {
		const { one, two, at } = remoteAndClones();
		let rival = 0;
		assert.throws(
			() =>
				publishAttestation({
					cwd: one,
					remote: "origin",
					envelopeText: envelopeFor("1".repeat(40), at),
					beforePush: () => {
						rival += 1;
						publishAttestation({
							cwd: two,
							remote: "origin",
							envelopeText: envelopeFor(
								String(rival + 1)
									.repeat(40)
									.slice(0, 40),
								at,
							),
						});
					},
				}),
			/kept moving/u,
		);
		assert.equal(rival, PUBLISH_ATTEMPTS);
	});

	it("pushes nothing unless the base the record names would accept it", () => {
		const { remote, one, at } = remoteAndClones();
		const noBranch = () =>
			assert.equal(git(remote, ["for-each-ref"]), "", "nothing was pushed");
		// Signed by a key the base does not trust.
		const stranger = generateKeyPairSync("ed25519").privateKey;
		assert.throws(
			() =>
				publishAttestation({
					cwd: one,
					remote: "origin",
					envelopeText: envelopeFor("1".repeat(40), at, stranger),
				}),
			/not publishing[\s\S]*not a trusted attestor at the base commit/u,
		);
		noBranch();
		// A base that is not in this repository, or whose tree is another one.
		for (const other of [
			{ base: "9".repeat(40), baseTree: at.baseTree },
			{ base: at.base, baseTree: "9".repeat(40) },
		])
			assert.throws(
				() =>
					publishAttestation({
						cwd: one,
						remote: "origin",
						envelopeText: envelopeFor("1".repeat(40), other),
					}),
				/not publishing/u,
			);
		noBranch();
		// Changed after it was signed.
		const altered = envelopeFor("1".repeat(40), at).replace(
			'"ci-guard"',
			'"secret-scan"',
		);
		assert.throws(
			() =>
				publishAttestation({
					cwd: one,
					remote: "origin",
					envelopeText: altered,
				}),
			/not publishing/u,
		);
		noBranch();
		// An expired key: verified with the clock a workflow would use.
		assert.throws(
			() =>
				publishAttestation({
					cwd: one,
					remote: "origin",
					envelopeText: envelopeFor("1".repeat(40), at),
					nowMs: Date.now() + 2 * 24 * 60 * 60 * 1000,
				}),
			/not publishing[\s\S]*expired/u,
		);
		noBranch();
		assert.equal(
			verifyRecord({
				cwd: one,
				envelopeText: envelopeFor("1".repeat(40), at),
				nowMs: Date.now(),
			}).attested,
			true,
		);
	});

	it("only ever builds the path from an object id", () => {
		const { remote, one, at } = remoteAndClones();
		for (const tree of ["../../../etc/passwd", "main", "1".repeat(39), ""]) {
			assert.throws(() =>
				publishAttestation({
					cwd: one,
					remote: "origin",
					envelopeText: envelopeFor(tree, at),
				}),
			);
			assert.equal(git(remote, ["for-each-ref"]), "");
		}
	});

	it("never prints the remote's URL or what is in it", () => {
		// Git repeats the URL in its errors, and a push URL can carry a token.
		assert.equal(
			scrubRemote(
				"Command failed: git push --quiet https://bot:ghp_s3cr3t@github.com/acme/app.git abc:refs/heads/ci-attestations\nfatal: unable to access 'https://bot:ghp_s3cr3t@github.com/acme/app.git/': The requested URL returned error: 403",
				"https://bot:ghp_s3cr3t@github.com/acme/app.git",
				"origin",
			),
			"Command failed: git push --quiet origin abc:refs/heads/ci-attestations\nfatal: unable to access 'origin/': The requested URL returned error: 403",
		);
		// A URL git mentions that is not the remote's own still loses its credentials.
		assert.equal(
			scrubRemote(
				"redirected to https://user:tok@mirror.example/x.git and ssh://git:pw@host/y",
				"https://other.example/z.git",
				"origin",
			),
			"redirected to https://***@mirror.example/x.git and ssh://***@host/y",
		);
		assert.equal(
			scrubRemote("nothing to hide", "", "origin"),
			"nothing to hide",
		);

		// End to end: a remote that refuses the connection, with a token in its URL.
		const { one, at } = remoteAndClones();
		const url = "http://bot:s3cr3t-push-token@127.0.0.1:9/acme/app.git";
		git(one, ["remote", "set-url", "origin", url]);
		const before = { upper: process.env.NO_PROXY, lower: process.env.no_proxy };
		process.env.NO_PROXY = "127.0.0.1";
		process.env.no_proxy = "127.0.0.1";
		try {
			let message = "";
			try {
				publishAttestation({
					cwd: one,
					remote: "origin",
					envelopeText: envelopeFor("1".repeat(40), at),
				});
			} catch (cause) {
				assert.ok(cause instanceof AttestError);
				message = cause.message;
			}
			assert.notEqual(message, "", "the push must fail");
			assert.doesNotMatch(message, /s3cr3t-push-token/u);
			assert.doesNotMatch(message, /127\.0\.0\.1:9\/acme/u);
			assert.match(message, /origin/u);
		} finally {
			if (before.upper === undefined) delete process.env.NO_PROXY;
			else process.env.NO_PROXY = before.upper;
			if (before.lower === undefined) delete process.env.no_proxy;
			else process.env.no_proxy = before.lower;
		}
	});

	it("refuses to publish something that is not an attestation", () => {
		const { one } = remoteAndClones();
		assert.throws(() =>
			publishAttestation({ cwd: one, remote: "origin", envelopeText: "{}" }),
		);
	});
});
