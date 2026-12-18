import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	checkpointBinding,
	checkpointPolicyMatches,
	verifiedCheckpointLanes,
} from "../ci/lane-checkpoints.mts";
import {
	decideProvenTreeDelta,
	type FetchJson,
	independentSettingsBase,
	PR_FABRIC_REUSE_SETTING,
	type ProvenTreeReads,
	type PullRequestRun,
	main as prFabricMain,
	prFabricTestedArtifactName,
	provenTreeReads,
	UNREAD_RUNS_REASON,
} from "../ci/pr-fabric-reuse.mts";
import { type Git, provenTreeBase, runGit } from "../ci/proven-tree.mts";
import { gitEnvironment } from "../lib/pins-git-core.ts";

const repo = "Hobo-Labs/HoBo";
const base = "b".repeat(40);
const prHead = "f".repeat(40);
const proven = "a".repeat(40);
const tested = "c".repeat(40);
const tree = "e".repeat(40);
const ref = `refs/heads/gh-readonly-queue/main/pr-12-${base}`;

const input = {
	eventName: "merge_group",
	ref,
	enabled: true,
	repository: repo,
	workflowBasename: "hobo-ci.yml",
	baseSha: base,
};

const greenRun = (over: Partial<PullRequestRun> = {}): PullRequestRun => ({
	id: 55,
	event: "pull_request",
	status: "completed",
	conclusion: "success",
	path: ".github/workflows/hobo-ci.yml",
	head_sha: prHead,
	repository: { full_name: repo },
	head_repository: { full_name: repo },
	pull_requests: [{ number: 12 }],
	...over,
});

const reads = (over: Partial<ProvenTreeReads> = {}): ProvenTreeReads => ({
	pull: async () => ({
		number: 12,
		head: { sha: prHead, repo: { full_name: repo } },
		base: { ref: "main", sha: "9".repeat(40) },
	}),
	runs: async () => [greenRun()],
	artifacts: async () => [
		{ name: "ci-trace-55" },
		{ name: prFabricTestedArtifactName(proven, tree) },
	],
	commit: async (sha) =>
		sha === proven
			? {
					commit: { tree: { sha: tree } },
					parents: [{ sha: tested }, { sha: prHead }],
				}
			: undefined,
	contains: async (ancestor, descendant) =>
		ancestor === tested && descendant === base,
	...over,
});

const reason = async (over: Partial<ProvenTreeReads>, extra = {}) => {
	const decision = await decideProvenTreeDelta({
		...input,
		...extra,
		reads: reads(over),
	});
	assert.equal(decision.proven, false);
	return decision.reason;
};

it("keeps active policy, unknown paths, mode changes and incomplete Git evidence out of checkpoint reuse", () => {
	const doc = "scripts/ci/README.md";
	const model = "scripts/ci/lanes/pricing-models.sh";
	const row = (path: string, mode = "100755", target = mode) =>
		`:${mode} ${target} ${base} ${prHead} M\0${path}\0`;
	const spec = (events: string[]) =>
		JSON.stringify({ id: "pricing-models", events });
	const manual = spec(["workflow_dispatch"]);
	const eligible = (diff: string | undefined, config?: string) =>
		checkpointPolicyMatches(
			(args) => (args[0] === "diff" ? diff : config),
			base,
			prHead,
		);
	assert.ok(eligible(""));
	assert.ok(eligible(row(doc, "100644")));
	for (const path of [
		".github/actions/provider-setup/action.yml",
		".github/actions/provider-cache/action.yml",
		"scripts/ci/provider-push.mts",
	]) {
		const diff = row(path, "100644");
		const allowed = `${base}:.github/workflows/aws-emulator.yml`;
		assert.ok(eligible(diff, allowed));
		assert.equal(eligible(diff), false);
		assert.equal(
			eligible(diff, `${allowed}\n${base}:.github/workflows/hobo-ci.yml`),
			false,
		);
		assert.equal(eligible(row(path, "100755")), false);
		assert.equal(
			eligible(
				row(path, "100644") + row("scripts/ci/lanes/workspace-tests.sh"),
				allowed,
			),
			false,
		);
	}
	assert.ok(eligible(row(model) + row(doc, "100644"), manual));
	for (const change of [
		undefined,
		row(model).slice(0, -1),
		row(model, "120000"),
		row(model, "100755", "100644"),
		row(doc),
		row(`${model}\n`),
		row(".github/workflows/hobo-ci.yml"),
		row(model) + row("scripts/ci/lanes/pricing-models.json", "100644"),
		row("scripts/ci/lanes/workspace-tests.sh"),
		row("scripts/ci/ci-lanes.mts", "100644"),
	])
		assert.equal(eligible(change, manual), false);
	for (const config of [
		undefined,
		"{",
		spec([]),
		spec(["merge_group"]),
		spec(["workflow_dispatch", "pull_request"]),
	])
		assert.equal(eligible(row(model), config), false);
});

for (const workspaceCoverage of ["all", "narrower"] as const) {
	it(`checks ${workspaceCoverage} PR coverage through the checkpoint CLI on real trees`, (context) => {
		const directory = mkdtempSync(join(tmpdir(), "hobo-checkpoint-git-"));
		context.after(() => rmSync(directory, { recursive: true, force: true }));
		const git = (...args: string[]) =>
			execFileSync("git", args, {
				cwd: directory,
				env: gitEnvironment(),
				encoding: "utf8",
				stdio: ["ignore", "pipe", "pipe"],
			}).trim();
		const commit = (message: string) =>
			git(
				"-c",
				"user.name=Fixture",
				"-c",
				"user.email=fixture@example.invalid",
				"-c",
				"core.hooksPath=/dev/null",
				"commit",
				"--no-gpg-sign",
				"-qm",
				message,
			);
		git("init", "-qb", "main");
		const manual = join(directory, "scripts/ci/lanes/pricing-models.sh");
		mkdirSync(join(directory, "scripts/ci/lanes"), { recursive: true });
		writeFileSync(manual, "exit 0\n", { mode: 0o755 });
		writeFileSync(
			join(directory, "scripts/ci/lanes/pricing-models.json"),
			JSON.stringify({ id: "pricing-models", events: ["workflow_dispatch"] }),
		);
		writeFileSync(join(directory, "scripts/ci/README.md"), "before");
		writeFileSync(join(directory, "base.txt"), "base");
		writeFileSync(
			join(directory, "pnpm-workspace.yaml"),
			"packages:\n  - 'apps/*'\n  - 'vendor/*'\n",
		);
		if (workspaceCoverage === "narrower") {
			mkdirSync(join(directory, "vendor/fixture"), { recursive: true });
			writeFileSync(
				join(directory, "vendor/fixture/package.json"),
				'{"name":"vendor-fixture"}',
			);
		}
		writeFileSync(
			join(directory, "pnpm-lock.yaml"),
			"lockfileVersion: '9.0'\n",
		);
		git("add", ".");
		commit("base");
		const mergeBase = git("rev-parse", "HEAD");
		git("update-ref", "refs/remotes/origin/main", mergeBase);
		git("checkout", "-qb", "pr");
		if (workspaceCoverage === "all") {
			writeFileSync(manual, "echo changed\n");
			writeFileSync(join(directory, "scripts/ci/README.md"), "after");
		}
		writeFileSync(
			join(
				directory,
				workspaceCoverage === "all"
					? "change.txt"
					: "vendor/fixture/change.txt",
			),
			"tested",
		);
		if (workspaceCoverage === "all")
			writeFileSync(
				join(directory, "pnpm-lock.yaml"),
				"lockfileVersion: '9.0'\nsettings: {}\n",
			);
		git("add", ".");
		commit("change");
		git("checkout", "-q", "main");
		git(
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=fixture@example.invalid",
			"-c",
			"core.hooksPath=/dev/null",
			"merge",
			"--no-ff",
			"--no-gpg-sign",
			"--no-edit",
			"pr",
		);
		const testedCommit = git("rev-parse", "HEAD");
		const testedTree = git("rev-parse", "HEAD^{tree}");
		const lane = "scripts-tests:0/1";
		const workspace = "workspace-tests:0/1";
		const release = Array.from(
			{ length: 4 },
			(_, index) => `release-integration:${index}/4`,
		);
		const gate = "pr-gate-validation";
		const plan = [lane, workspace, ...release, gate].join(",");
		const env = {
			...gitEnvironment(),
			RUNNER_ENVIRONMENT: "github-hosted",
			ImageOS: "ubuntu24",
			ImageVersion: "fixture",
			GITHUB_SHA: testedCommit,
		};
		const cli = (args: string[], moreEnv: NodeJS.ProcessEnv = {}) =>
			execFileSync(
				process.execPath,
				[
					new URL("../ci/lane-checkpoints.mts", import.meta.url).pathname,
					...args,
				],
				{
					cwd: directory,
					env: { ...env, ...moreEnv },
					encoding: "utf8",
					stdio: ["ignore", "pipe", "pipe"],
				},
			).trim();
		const results = join(directory, "results.json");
		writeFileSync(
			results,
			JSON.stringify(
				[lane, workspace, ...release].map((id) => ({ id, status: "passed" })),
			),
		);
		const name = cli(["record", results, plan]);
		const relay = {
			RUNNER_ENVIRONMENT: "self-hosted",
			ImageVersion: "",
			ImageOS: "",
		};
		const relayName = cli(["record", results, plan], relay);
		assert.match(name, /^pr-fabric-lanes-v2-/u);
		assert.match(name, /-1104$/u);
		const nativeAffected = { HOBO_TURBO_USE_AFFECTED: "1" };
		const affectedName = cli(["record", results, plan], nativeAffected);
		assert.match(affectedName, /-1104$/u);
		writeFileSync(
			results,
			JSON.stringify(
				[lane, workspace, ...release.slice(1)].map((id) => ({
					id,
					status: "passed",
				})),
			),
		);
		const partial = cli(["record", results, plan]);
		assert.match(partial, /-1100$/u);
		git("checkout", "-q", "--detach", "pr");
		assert.notEqual(git("rev-parse", "HEAD"), testedCommit);
		assert.equal(git("rev-parse", "HEAD^{tree}"), testedTree);
		const evidence = {
			PROVEN_LANE_CHECKPOINT: name,
			PROVEN_PR_TREE: testedTree,
			PROVEN_PR_BASE: testedCommit,
			CI_BASE: mergeBase,
		};
		const mandatory = workspaceCoverage === "all" ? [gate] : [workspace, gate];
		assert.equal(cli(["verify", plan], evidence), mandatory.join(","));
		const workflow = new URL("../ci/workflow.mts", import.meta.url).href;
		const beforeInstall = (event: string, version: string) =>
			execFileSync(
				process.execPath,
				[
					"--input-type=module",
					"--eval",
					`import {remainingLanes} from ${JSON.stringify(workflow)}; process.stdout.write(remainingLanes(process.argv[1],process.argv[2],process.argv[3]));`,
					event,
					mergeBase,
					plan,
				],
				{
					cwd: directory,
					env: { ...env, ...evidence, CI_BASE: "", ImageVersion: version },
					encoding: "utf8",
					stdio: ["ignore", "pipe", "pipe"],
				},
			);
		assert.equal(
			beforeInstall("merge_group", env.ImageVersion),
			mandatory.join(","),
		);
		assert.equal(beforeInstall("pull_request", env.ImageVersion), plan);
		assert.equal(beforeInstall("merge_group", "different"), plan);

		if (
			process.platform === "linux" &&
			existsSync("/var/lib/dpkg/status") &&
			existsSync("/etc/os-release")
		) {
			assert.match(relayName, /-1104$/u);
			assert.notEqual(relayName, name);
			const receipt = { ...evidence, PROVEN_LANE_CHECKPOINT: relayName };
			assert.equal(cli(["verify", plan], receipt), plan);
			assert.equal(
				cli(["verify", plan], { ...receipt, ...relay }),
				mandatory.join(","),
			);
		}
		assert.equal(
			cli(["verify", plan], {
				...evidence,
				...nativeAffected,
				PROVEN_LANE_CHECKPOINT: affectedName,
			}),
			[workspace, gate].join(","),
		);
		assert.equal(
			cli(["verify", plan], { ...evidence, PROVEN_LANE_CHECKPOINT: partial }),
			[...mandatory.slice(0, -1), ...release, gate].join(","),
		);
		assert.equal(
			cli(["verify", plan], {
				...evidence,
				PROVEN_LANE_CHECKPOINT: name
					.replace("lanes-v2-", "lanes-v1-")
					.slice(0, -1),
			}),
			[...mandatory.slice(0, -1), ...release, gate].join(","),
		);
		assert.equal(
			cli(["verify", plan], {
				...evidence,
				PROVEN_LANE_CHECKPOINT: name.slice(0, -1),
			}),
			plan,
		);
		assert.equal(
			cli(["verify", plan], { ...evidence, ImageVersion: "other" }),
			plan,
		);
		const baseTree = git("rev-parse", `${mergeBase}^{tree}`);
		const unrelatedBase = git(
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=fixture@example.invalid",
			"commit-tree",
			"--no-gpg-sign",
			baseTree,
			"-p",
			mergeBase,
			"-m",
			"same tree, separate lineage",
		);
		assert.equal(
			cli(["verify", plan], { ...evidence, CI_BASE: unrelatedBase }),
			plan,
		);
		writeFileSync(join(directory, "change.txt"), "untested");
		git("add", "change.txt");
		commit("group adds another change");
		assert.equal(cli(["verify", plan], evidence), plan);
	});
}

it("credits only impact when a separate provider setting advanced main and reconstruction matches", async (context) => {
	const before = process.cwd();
	const directory = mkdtempSync(join(tmpdir(), "hobo-settings-"));
	context.after(() => {
		process.chdir(before);
		rmSync(directory, { recursive: true, force: true });
	});
	process.chdir(directory);
	const git = (...args: string[]) =>
		execFileSync("git", args, {
			encoding: "utf8",
			env: gitEnvironment(),
		}).trim();
	const commit = (path: string, contents: string) => {
		writeFileSync(path, contents);
		git("add", path);
		git(
			"-c",
			"user.name=Fixture",
			"-c",
			"user.email=fixture@example.invalid",
			"commit",
			"--no-gpg-sign",
			"-qm",
			"settings",
		);
		return git("rev-parse", "HEAD");
	};
	git("init", "-qb", "main");
	const cf = "packages/internal/providers/cloud/cloudflare-yard";
	const other = "packages/internal/providers/cd/gitops";
	for (const dir of [cf, other]) mkdirSync(dir, { recursive: true });
	const config = `${cf}/vitest.config.ts`;
	const guide = `${other}/README.md`;
	commit(
		"pnpm-workspace.yaml",
		readFileSync(join(before, "pnpm-workspace.yaml"), "utf8"),
	);
	commit(`${cf}/package.json`, JSON.stringify({ name: "fixture" }));
	commit(config, "old");
	commit(`${cf}/README.md`, "old");
	const parent = commit(guide, "old");
	const pr = commit(config, "proposed");
	const recorded = git("rev-parse", "HEAD^{tree}");
	git("switch", "-qc", "queue", parent);
	const advance = commit(guide, "next");
	git("update-ref", "refs/remotes/origin/main", advance);
	commit(config, "proposed");
	const current = git("rev-parse", "HEAD^{tree}");
	const env = {
		RUNNER_ENVIRONMENT: "github-hosted",
		ImageOS: "ubuntu24",
		ImageVersion: "one",
	};
	const name = [
		"pr-fabric-lanes-v3",
		pr,
		checkpointBinding(parent, pr, recorded, env),
		"01011",
	].join("-");
	const decision = await decideProvenTreeDelta({
		...input,
		ref: ref.replace(base, advance),
		baseSha: advance,
		checkedOutTree: current,
		allowIndependentSettings: true,
		reads: reads({
			artifacts: async () => [
				{ name: prFabricTestedArtifactName(pr, recorded) },
				{ name },
			],
			commit: async () => ({
				commit: { tree: { sha: recorded } },
				parents: [{ sha: parent }, { sha: prHead }],
			}),
			contains: async (a, b) => a === parent && b === advance,
		}),
	});
	assert.equal(decision.laneCheckpoint, name);
	const gate = "pr-gate-validation";
	const planned = [gate, "workspace-tests:0/1", "release-integration:0/1"];
	const check = (runtime: NodeJS.ProcessEnv) =>
		verifiedCheckpointLanes({
			name,
			proven: pr,
			tree: recorded,
			base: advance,
			planned,
			env: runtime,
			git: runGit,
			settingsBase: independentSettingsBase,
			workspaceCovered: () => true,
		});
	assert.deepEqual(check(env), [gate]);
	assert.deepEqual(check({ ...env, ImageVersion: "two" }), []);
	assert.deepEqual(check({ ...env, HOBO_TURBO_USE_AFFECTED: "1" }), []);
	assert.equal(git("write-tree"), current);
	commit(config, "different bytes");
	assert.deepEqual(check(env), []);
	commit("unrelated.txt", "other");
	assert.deepEqual(check(env), []);
	git("switch", "-qc", "overlap", parent);
	const overlap = commit(`${cf}/README.md`, "next");
	commit(config, "proposed");
	assert.equal(
		independentSettingsBase(overlap, git("rev-parse", "HEAD^{tree}"), recorded),
		undefined,
	);
});

describe("the proven-tree delta decision", () => {
	it("only supplies a live checkpoint bound to the tested commit", async () => {
		const digest = "e".repeat(64);
		const checkpoint = `pr-fabric-lanes-v2-${proven}-${digest}-1314`;
		const decision = await decideProvenTreeDelta({
			...input,
			reads: reads({
				artifacts: async () => [
					{ name: prFabricTestedArtifactName(proven, tree) },
					{ name: `pr-fabric-lanes-v1-${base}-${digest}-131` },
					{ name: `pr-fabric-lanes-v1-${proven}-${digest}-111`, expired: true },
					{ name: checkpoint },
				],
			}),
		});
		assert.equal(decision.laneCheckpoint, checkpoint);
	});
	it("falls back to an older verified checkpoint if the newer run has ambiguous receipts", async () => {
		const prefix = `pr-fabric-lanes-v1-${proven}-${"e".repeat(64)}`;
		const verifiedName = prFabricTestedArtifactName(proven, tree);
		const unambiguous = { name: `${prefix}-131` };
		const ambiguous = { name: `${prefix}-111` };
		const decision = await decideProvenTreeDelta({
			...input,
			reads: reads({
				runs: async () => [greenRun({ id: 55 }), greenRun({ id: 40 })],
				artifacts: async (runId) => [
					{ name: verifiedName },
					unambiguous,
					...(runId === 55 ? [ambiguous] : []),
				],
			}),
		});
		assert.equal(decision.runId, 40);
		assert.equal(decision.laneCheckpoint, unambiguous.name);
	});
	it("checks an older matching receipt without looking up the newer different tree", async () => {
		const otherTree = "d".repeat(40);
		const otherCommit = "2".repeat(40);
		const checkpoint = `pr-fabric-lanes-v2-${proven}-${"e".repeat(64)}-1114`;
		const consulted: string[] = [];
		const decision = await decideProvenTreeDelta({
			...input,
			checkedOutTree: tree,
			reads: reads({
				runs: async () => [greenRun({ id: 55 }), greenRun({ id: 40 })],
				artifacts: async (runId) =>
					runId === 55
						? [{ name: prFabricTestedArtifactName(otherCommit, otherTree) }]
						: [
								{ name: prFabricTestedArtifactName(proven, tree) },
								{ name: checkpoint },
							],
				commit: async (sha) => {
					consulted.push(sha);
					return {
						commit: { tree: { sha: tree } },
						parents: [{ sha: base }, { sha: prHead }],
					};
				},
			}),
		});
		assert.deepEqual(consulted, [proven]);
		assert.equal(decision.laneCheckpoint, checkpoint);
	});
	it("observes foreign trees without granting coverage or fetching their commits", async () => {
		const checkpoint = `pr-fabric-lanes-v3-${proven}-${"e".repeat(64)}-04111`;
		for (const { receipts, expected } of [
			{ receipts: [{ name: checkpoint }], expected: 1 },
			{ receipts: [{ name: checkpoint, expired: true }], expected: 0 },
			{ receipts: [{ name: checkpoint }, { name: checkpoint }], expected: 0 },
		]) {
			const decision = await decideProvenTreeDelta({
				...input,
				checkedOutTree: "d".repeat(40),
				reads: reads({
					artifacts: async () => [
						{ name: prFabricTestedArtifactName(proven, tree) },
						...receipts,
					],
					commit: async () => assert.fail("unmatched tree fetched"),
				}),
			});
			assert.deepEqual(decision, {
				proven: false,
				reason: `checkpoint shadow: different trees=1, workspace receipts on different trees=${expected}, matching trees with different bases=0`,
			});
		}
	});
	it("rejects a matching checkout tested against a different queue base", async () => {
		const decision = await decideProvenTreeDelta({
			...input,
			checkedOutTree: tree,
			reads: reads(),
		});
		assert.equal(decision.proven, false);
		assert.match(decision.reason, /matching trees with different bases=1/u);
	});
	it("names the tested merge commit of the newest green run for the current head", async () => {
		const decision = await decideProvenTreeDelta({
			...input,
			reads: reads({
				runs: async () => [greenRun({ id: 40 }), greenRun({ id: 55 })],
				artifacts: async (runId) =>
					runId === 55
						? [{ name: prFabricTestedArtifactName(proven, tree) }]
						: [],
			}),
		});
		assert.deepEqual(decision, {
			proven: true,
			reason: `proven-tree delta from ${proven} (pr 12, run 55)`,
			base: proven,
			tree,
			testedBase: tested,
			runId: 55,
			pr: 12,
		});
	});

	it("falls back to an older green run when the newest recorded nothing", async () => {
		const decision = await decideProvenTreeDelta({
			...input,
			reads: reads({
				runs: async () => [greenRun({ id: 40 }), greenRun({ id: 55 })],
				artifacts: async (runId) =>
					runId === 40
						? [{ name: prFabricTestedArtifactName(proven, tree) }]
						: [{ name: "ci-trace-55" }],
			}),
		});
		assert.equal(decision.proven, true);
		assert.equal(decision.runId, 40);
	});

	it("refuses a missing or expired artifact", async () => {
		assert.equal(
			await reason({ artifacts: async () => [{ name: "ci-trace-55" }] }),
			"no green PR Fabric run recorded the tree it tested",
		);
		assert.equal(
			await reason({
				artifacts: async () => [
					{ name: prFabricTestedArtifactName(proven, tree), expired: true },
				],
			}),
			"no green PR Fabric run recorded the tree it tested",
		);
		assert.equal(
			await reason({
				artifacts: async () => [{ name: `pr-fabric-tested-${proven}-short` }],
			}),
			"no green PR Fabric run recorded the tree it tested",
		);
		assert.equal(
			await reason({ artifacts: async () => undefined }),
			"the artifacts of run 55 could not be read",
		);
	});

	it("refuses runs that did not finish green for this pull request's head", async () => {
		const none =
			"no green PR Fabric run tested this pull request's current head";
		for (const run of [
			greenRun({ conclusion: "failure" }),
			greenRun({ conclusion: "cancelled" }),
			greenRun({ status: "in_progress", conclusion: null }),
			greenRun({ event: "push" }),
			greenRun({ path: ".github/workflows/other.yml" }),
			greenRun({ head_sha: "1".repeat(40) }),
			greenRun({ pull_requests: [{ number: 13 }] }),
			greenRun({ head_repository: { full_name: "fork/HoBo" } }),
			greenRun({ id: 0 }),
		])
			assert.equal(await reason({ runs: async () => [run] }), none);
		assert.equal(
			await reason({ runs: async () => undefined }),
			UNREAD_RUNS_REASON,
		);
	});

	it("refuses a recorded commit that is not the merge of the pull request's current head", async () => {
		assert.equal(
			await reason({
				commit: async () => ({
					commit: { tree: { sha: tree } },
					parents: [{ sha: tested }, { sha: "1".repeat(40) }],
				}),
			}),
			"the tested commit is not a merge of the pull request's head",
		);
		assert.equal(
			await reason({
				commit: async () => ({
					commit: { tree: { sha: tree } },
					parents: [{ sha: tested }],
				}),
			}),
			"the tested commit is not a merge of the pull request's head",
		);
		assert.equal(
			await reason({
				pull: async () => ({
					number: 12,
					head: { sha: "1".repeat(40), repo: { full_name: repo } },
					base: { ref: "main" },
				}),
				runs: async () => [greenRun({ head_sha: "1".repeat(40) })],
			}),
			"the tested commit is not a merge of the pull request's head",
		);
	});

	it("refuses a tree that differs from the recorded one", async () => {
		assert.equal(
			await reason({
				commit: async () => ({
					commit: { tree: { sha: "d".repeat(40) } },
					parents: [{ sha: tested }, { sha: prHead }],
				}),
			}),
			"the tested commit's tree is not the recorded tree",
		);
		assert.equal(
			await reason({ commit: async () => undefined }),
			`the tested commit ${proven} could not be read`,
		);
	});

	it("refuses a tested base the merge group's base does not contain", async () => {
		assert.equal(
			await reason({ contains: async () => false }),
			"the tested base is not an ancestor of the merge group's base",
		);
		assert.equal(
			await reason({ contains: async () => undefined }),
			"the ancestry of the tested base could not be read",
		);
	});
	it("reuses a matching tested base without an ancestry request", async () => {
		const decision = await decideProvenTreeDelta({
			...input,
			checkedOutTree: tree,
			reads: reads({
				commit: async () => ({
					commit: { tree: { sha: tree } },
					parents: [{ sha: base }, { sha: prHead }],
				}),
				contains: async () => assert.fail("matching commits need no compare"),
			}),
		});
		assert.equal(decision.testedBase, base);
	});

	it("refuses before any read outside a readable merge-queue entry", async () => {
		const untouched = reads({
			pull: async () => assert.fail("no read"),
		});
		for (const [extra, why] of [
			[{ enabled: false }, `${PR_FABRIC_REUSE_SETTING} is false`],
			[{ eventName: "pull_request" }, "not a merge group"],
			[{ ref: "refs/heads/main" }, "the merge-queue branch is not readable"],
			[
				{ baseSha: "c".repeat(40) },
				"the branch's base does not match the event",
			],
		] as const) {
			const decision = await decideProvenTreeDelta({
				...input,
				...extra,
				reads: untouched,
			});
			assert.deepEqual(decision, { proven: false, reason: why });
		}
		assert.equal(
			await reason({ pull: async () => undefined }),
			"pull request 12 could not be read",
		);
		assert.equal(
			await reason({
				pull: async () => ({
					number: 12,
					head: { sha: prHead, repo: { full_name: "fork/HoBo" } },
					base: { ref: "main" },
				}),
			}),
			"the pull request's head is in another repository",
		);
	});
});

describe("the proven-tree reads", () => {
	it("reads runs for the head, run artifacts, the commit and the ancestry", async () => {
		const urls: string[] = [];
		const answers = new Map(
			Object.entries({
				[`/repos/${repo}/actions/workflows/hobo-ci.yml/runs?event=pull_request&status=success&head_sha=${prHead}&per_page=30`]:
					{ workflow_runs: [greenRun()] },
				[`/repos/${repo}/actions/runs/55/artifacts?per_page=100`]: {
					artifacts: [
						{ name: prFabricTestedArtifactName(proven, tree), expired: false },
					],
				},
				[`/repos/${repo}/commits/${proven}`]: {
					commit: { tree: { sha: tree } },
					parents: [{ sha: tested }, { sha: prHead }],
				},
				[`/repos/${repo}/compare/${tested}...${base}`]: {
					merge_base_commit: { sha: tested },
				},
				[`/repos/${repo}/compare/${base}...${tested}`]: {
					merge_base_commit: { sha: tested },
				},
			}),
		);
		const fetchJson: FetchJson = async (url) => {
			urls.push(url);
			const body = answers.get(url.replace("https://api.github.com", ""));
			if (body === undefined) throw new Error(`unexpected ${url}`);
			return { ok: true, status: 200, json: async () => body };
		};
		const live = provenTreeReads({
			apiUrl: "https://api.github.com/",
			repository: repo,
			token: "token",
			workflowBasename: "hobo-ci.yml",
			fetch: fetchJson,
		});
		assert.deepEqual(await live.runs(prHead), [greenRun()]);
		assert.deepEqual(await live.artifacts(55), [
			{ name: prFabricTestedArtifactName(proven, tree), expired: false },
		]);
		assert.deepEqual(await live.commit(proven), {
			commit: { tree: { sha: tree } },
			parents: [{ sha: tested }, { sha: prHead }],
		});
		assert.equal(await live.contains(tested, base), true);
		assert.equal(await live.contains(base, tested), false);
		assert.equal(await live.pull(12), undefined);
		assert.equal(urls.length, 6);
	});

	it("answers nothing without a token or a usable answer", async () => {
		const offline = provenTreeReads({
			apiUrl: "https://api.github.com",
			repository: repo,
			token: "",
			workflowBasename: "hobo-ci.yml",
			fetch: async () => assert.fail("no fetch without a token"),
		});
		assert.equal(await offline.runs(prHead), undefined);
		assert.equal(await offline.artifacts(55), undefined);
		assert.equal(await offline.commit(proven), undefined);
		assert.equal(await offline.contains(tested, base), undefined);
		const failing = provenTreeReads({
			apiUrl: "https://api.github.com",
			repository: repo,
			token: "token",
			workflowBasename: "hobo-ci.yml",
			fetch: async () => ({ ok: false, status: 500, json: async () => ({}) }),
		});
		assert.equal(await failing.runs(prHead), undefined);
		assert.equal(await failing.artifacts(55), undefined);
		assert.equal(await failing.contains(tested, base), undefined);
	});
});

describe("the route job outputs", () => {
	it("writes empty proven-tree outputs when nothing can be read", async () => {
		const directory = mkdtempSync(join(tmpdir(), "hobo-proven-tree-main-"));
		try {
			const output = join(directory, "output");
			await prFabricMain({
				GITHUB_EVENT_NAME: "merge_group",
				GITHUB_REF: ref,
				GITHUB_REPOSITORY: repo,
				BASE_SHA: base,
				HEAD_SHA: "d".repeat(40),
				GITHUB_OUTPUT: output,
			});
			assert.equal(
				readFileSync(output, "utf8"),
				"reuse=false\nreuse-run=\nproven-base=\nproven-tree=\nproven-run=\nproven-pr=\nsmoke=false\n",
			);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
});

function fakeGit(over: Readonly<Record<string, string | undefined>> = {}) {
	const calls: string[] = [];
	const answers = new Map(
		Object.entries({
			[`cat-file -e ${proven}^{commit}`]: "",
			[`rev-parse ${proven}^{tree}`]: tree,
			[`merge-base --is-ancestor ${proven}^1 ${base}`]: "",
			"rev-parse HEAD^{tree}": "9".repeat(40),
			"rev-parse HEAD": "8".repeat(40),
			[`commit-tree --no-gpg-sign ${"9".repeat(40)} -p ${"8".repeat(40)} -p ${proven} -m proven-tree delta from ${proven}`]:
				"7".repeat(40),
			[`checkout --quiet --detach ${"7".repeat(40)}`]: "",
			...over,
		}),
	);
	return {
		calls,
		git: ((args) => {
			const key = args.join(" ");
			calls.push(key);
			return answers.get(key);
		}) satisfies Git,
	};
}

describe("the proven-tree checkout", () => {
	it("verifies a base without creating a commit or changing the checkout", () => {
		const groupDiff = `diff --name-only --no-renames -z ${base} HEAD`;
		const provenDiff = `diff --name-only --no-renames -z ${proven} HEAD`;
		const { git, calls } = fakeGit({
			[groupDiff]: "a.ts\0b.ts\0",
			[provenDiff]: "b.ts\0",
		});
		assert.equal(
			provenTreeBase({ proven, tree, base, git, verifyOnly: true }).base,
			proven,
		);
		assert.deepEqual(calls, [
			`cat-file -e ${proven}^{commit}`,
			`rev-parse ${proven}^{tree}`,
			`merge-base --is-ancestor ${proven}^1 ${base}`,
			groupDiff,
			provenDiff,
		]);
		assert.equal(
			provenTreeBase({
				proven,
				tree: "d".repeat(40),
				base,
				git,
				verifyOnly: true,
			}).base,
			"",
		);
		const wider = fakeGit({
			[groupDiff]: "a.ts\0",
			[provenDiff]: "a.ts\0b.ts\0",
		});
		assert.equal(
			provenTreeBase({ proven, tree, base, git: wider.git, verifyOnly: true })
				.base,
			"",
		);
	});

	it("checks out the merge group tree over the proven commit and bases on it", () => {
		const { git, calls } = fakeGit();
		assert.deepEqual(provenTreeBase({ proven, tree, base, git }), {
			base: proven,
			reason: `HEAD is ${"7".repeat(40)}: the tree of ${"8".repeat(40)} over ${proven}`,
		});
		assert.equal(calls.at(-1), `checkout --quiet --detach ${"7".repeat(40)}`);
	});

	it("tries a fetch for a proven commit it does not hold", () => {
		const { git, calls } = fakeGit({
			[`cat-file -e ${proven}^{commit}`]: undefined,
			[`fetch --no-tags --quiet origin ${proven}`]: "",
		});
		assert.equal(provenTreeBase({ proven, tree, base, git }).base, base);
		assert.ok(calls.includes(`fetch --no-tags --quiet origin ${proven}`));
	});

	it("keeps the merge group base whenever the proof does not hold", () => {
		const cases: [Record<string, string | undefined>, string][] = [
			[
				{
					[`cat-file -e ${proven}^{commit}`]: undefined,
					[`fetch --no-tags --quiet origin ${proven}`]: undefined,
				},
				`the proven commit ${proven} could not be fetched`,
			],
			[
				{ [`rev-parse ${proven}^{tree}`]: "d".repeat(40) },
				"the proven commit's tree is not the recorded tree",
			],
			[
				{ [`merge-base --is-ancestor ${proven}^1 ${base}`]: undefined },
				"the proven commit's base is not in the merge group base",
			],
			[
				{ [`checkout --quiet --detach ${"7".repeat(40)}`]: undefined },
				"the descendant of the proven commit could not be checked out",
			],
		];
		for (const [over, why] of cases) {
			const { git } = fakeGit(over);
			assert.deepEqual(provenTreeBase({ proven, tree, base, git }), {
				base,
				reason: why,
			});
		}
		const { git } = fakeGit();
		assert.equal(
			provenTreeBase({ proven: "", tree, base, git }).reason,
			"no proven tree was named",
		);
		assert.equal(
			provenTreeBase({ proven, tree, base: "", git }).reason,
			"the merge group base is not known",
		);
	});

	it("makes merge-base answer the proven commit in a real repository", () => {
		const directory = mkdtempSync(join(tmpdir(), "hobo-proven-tree-git-"));
		const run = (...args: string[]) =>
			execFileSync("git", args, {
				cwd: directory,
				encoding: "utf8",
				env: {
					...gitEnvironment(),
					GIT_AUTHOR_NAME: "t",
					GIT_AUTHOR_EMAIL: "t@t",
					GIT_COMMITTER_NAME: "t",
					GIT_COMMITTER_EMAIL: "t@t",
				},
			}).trim();
		const commit = (file: string, text: string, message: string) => {
			writeFileSync(join(directory, file), text);
			run("add", file);
			run("commit", "--quiet", "--no-gpg-sign", "-m", message);
			return run("rev-parse", "HEAD");
		};
		try {
			run("init", "--quiet", "-b", "main");
			const old = commit("a.txt", "a\n", "old main");
			run("checkout", "--quiet", "-b", "pr");
			const head = commit("pr.txt", "pr\n", "pr");
			run("checkout", "--quiet", "main");
			const moved = commit("b.txt", "b\n", "main moves");
			run("checkout", "--quiet", "--detach", old);
			run("merge", "--quiet", "--no-ff", "--no-gpg-sign", "--no-edit", head);
			const testedMerge = run("rev-parse", "HEAD");
			const testedTree = run("rev-parse", "HEAD^{tree}");
			run("checkout", "--quiet", "--detach", moved);
			run("merge", "--quiet", "--squash", head);
			run("commit", "--quiet", "--no-gpg-sign", "-m", "merge group");
			const group = run("rev-parse", "HEAD");
			const git: Git = (args, env) => {
				try {
					return execFileSync("git", args, {
						cwd: directory,
						encoding: "utf8",
						stdio: ["ignore", "pipe", "ignore"],
						env: { ...gitEnvironment(), ...env },
					}).trim();
				} catch {
					return undefined;
				}
			};
			assert.equal(
				provenTreeBase({
					proven: testedMerge,
					tree: "1".repeat(40),
					base: moved,
					git,
				}).base,
				moved,
			);
			assert.equal(
				provenTreeBase({
					proven: testedMerge,
					tree: testedTree,
					base: moved,
					git,
				}).base,
				testedMerge,
			);
			assert.equal(run("merge-base", testedMerge, "HEAD"), testedMerge);
			assert.equal(
				run("rev-parse", "HEAD^{tree}"),
				run("rev-parse", `${group}^{tree}`),
			);
			assert.equal(run("rev-parse", "HEAD^1"), group);
			assert.equal(run("diff", "--name-only", testedMerge, "HEAD"), "b.txt");
			assert.equal(run("status", "--porcelain"), "");
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});
});
