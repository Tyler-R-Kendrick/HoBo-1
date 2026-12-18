import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import type { WorkspaceGraph } from "../ci/merge-group-classifier.mts";
import {
	AWAITING_EVIDENCE_REASON,
	type CommitAnswer,
	type CompareFiles,
	DEFAULT_REUSE_PR_FABRIC,
	decideMergeGroupPath,
	decidePrFabricReuse,
	type FetchJson,
	fetchPullRequestRuns,
	type MergeGroupPathReads,
	main,
	mergeGroupPathReads,
	mergeQueueEntry,
	PR_FABRIC_REUSE_SETTING,
	type PrFabricReads,
	type ProvenTreeDecision,
	type PullAnswer,
	type PullRequestRun,
	prFabricReads,
	prFabricTestedArtifactName,
	ROUTE_JOB_NAME,
	type RunArtifact,
	type RunJob,
	reusePrFabricSetting,
	UNREAD_RUNS_REASON,
} from "../ci/pr-fabric-reuse.mts";
import { type JsonValue, readRunnerRouting } from "../ci/runner-routing.mts";
import { withFields } from "./support/json-overlay.ts";

type CompareAnswer = Readonly<{
	merge_base_commit?: Readonly<{ sha?: string }>;
}>;
type GithubAnswer =
	| CommitAnswer
	| PullAnswer
	| CompareAnswer
	| Readonly<{ workflow_runs?: readonly PullRequestRun[] | string }>
	| Readonly<{ jobs?: readonly RunJob[] | string }>
	| Readonly<{ artifacts?: readonly RunArtifact[] | string }>;

const repo = "Hobo-Labs/HoBo";
const base = "b".repeat(40);
const mergeHead = "d".repeat(40);
const prHead = "f".repeat(40);
const tree = "e".repeat(40);
const ref = `refs/heads/gh-readonly-queue/main/pr-12-${base}`;

const decisionInput = {
	eventName: "merge_group",
	ref,
	enabled: true,
	repository: repo,
	workflowBasename: "hobo-ci.yml",
	headSha: mergeHead,
	baseSha: base,
};

const greenRun = (
	over: Omit<Partial<PullRequestRun>, "id"> & { id?: number | undefined } = {},
): PullRequestRun => ({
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

const routeSuccess = (): RunJob => ({
	name: ROUTE_JOB_NAME,
	status: "completed",
	conclusion: "success",
});

const testedArtifact = (over: Partial<RunArtifact> = {}): RunArtifact => ({
	name: prFabricTestedArtifactName("a".repeat(40), tree),
	...over,
});

const happyReads = (over: Partial<PrFabricReads> = {}): PrFabricReads => ({
	commit: async (sha) =>
		sha === mergeHead
			? { commit: { tree: { sha: tree } }, parents: [{ sha: base }] }
			: sha === prHead
				? { commit: { tree: { sha: tree } } }
				: undefined,
	pull: async () => ({
		number: 12,
		head: { sha: prHead, repo: { full_name: repo } },
		base: { ref: "main", sha: base },
	}),
	mergeBase: async () => base,
	jobs: async () => [routeSuccess()],
	artifacts: async () => [testedArtifact()],
	...over,
});

const refuse = async (
	over: Parameters<typeof decidePrFabricReuse>[0],
): Promise<string> => {
	const decision = await decidePrFabricReuse(over);
	assert.equal(decision.reuse, false);
	return decision.reason;
};

describe("the merge-queue entry branch name", () => {
	it("carries the pull request number and the base tip", () => {
		assert.deepEqual(mergeQueueEntry(ref), { number: 12, base });
		assert.deepEqual(
			mergeQueueEntry(
				`refs/heads/gh-readonly-queue/main/pr-2919-${"c".repeat(40)}`,
			),
			{ number: 2919, base: "c".repeat(40) },
		);
	});

	it("refuses every other shape", () => {
		for (const other of [
			"",
			"refs/heads/main",
			`refs/heads/gh-readonly-queue/develop/pr-12-${base}`,
			`refs/heads/gh-readonly-queue/main/pr-12-${"b".repeat(7)}`,
			`refs/heads/gh-readonly-queue/main/pr-twelve-${base}`,
			`refs/heads/gh-readonly-queue/main/pr--${base}`,
			`refs/heads/gh-readonly-queue/main/pr-12-${"B".repeat(40)}x`,
		])
			assert.equal(mergeQueueEntry(other), undefined, other);
	});
});

describe("the committed reuse policy", () => {
	const policyText = (mergeGroup: JsonValue | undefined) => {
		const committed = JSON.parse(readFileSync(".hobo/ci.json", "utf8"));
		return JSON.stringify(
			withFields(committed, {
				runnerRouting: { ...committed.runnerRouting, mergeGroup },
			}),
		);
	};

	it("is off for an unreadable policy or a policy without the required block", () => {
		assert.equal(DEFAULT_REUSE_PR_FABRIC, false);
		assert.equal(
			PR_FABRIC_REUSE_SETTING,
			"runnerRouting.mergeGroup.reusePrFabric",
		);
		assert.equal(reusePrFabricSetting(undefined), false);
		assert.equal(reusePrFabricSetting("not json"), false);
		assert.equal(reusePrFabricSetting("{}"), false);
		assert.equal(reusePrFabricSetting(policyText(undefined)), false);
		assert.equal(
			reusePrFabricSetting(
				policyText({ reusePrFabric: "true", minPoolHealth: "healthy" }),
			),
			false,
		);
		assert.equal(
			reusePrFabricSetting(
				policyText({ reusePrFabric: true, minPoolHealth: "healthy", extra: 1 }),
			),
			false,
		);
		assert.equal(
			reusePrFabricSetting(policyText({ reusePrFabric: true })),
			false,
		);
		assert.equal(
			reusePrFabricSetting(
				policyText({ reusePrFabric: true, minPoolHealth: "healthy" }),
			),
			true,
		);
	});

	it("is the committed file's answer, and the block parses as policy", () => {
		const committed = readFileSync(".hobo/ci.json", "utf8");
		assert.equal(readRunnerRouting(committed)?.mergeGroup.reusePrFabric, true);
		assert.equal(reusePrFabricSetting(committed), true);
	});
});

describe("the reuse decision", () => {
	it("accepts a green same-repo run of this workflow for this entry", async () => {
		const decision = await decidePrFabricReuse({
			...decisionInput,
			runs: [greenRun()],
			reads: happyReads(),
		});
		assert.deepEqual(decision, {
			reuse: true,
			reason: `a green PR Fabric run tested this tree at this base (pr 12, run 55)`,
			runId: 55,
		});
	});

	it("refuses everything short of that", async () => {
		assert.equal(
			await refuse({
				...decisionInput,
				enabled: false,
				runs: [greenRun()],
				reads: happyReads(),
			}),
			`${PR_FABRIC_REUSE_SETTING} is false`,
		);
		for (const eventName of ["pull_request", "push", ""])
			assert.equal(
				await refuse({
					...decisionInput,
					eventName,
					runs: [greenRun()],
					reads: happyReads(),
				}),
				"not a merge group",
				eventName,
			);
		for (const other of [
			"refs/heads/main",
			`refs/heads/gh-readonly-queue/develop/pr-12-${base}`,
			`refs/heads/gh-readonly-queue/main/pr-12-${"b".repeat(7)}`,
			`refs/heads/gh-readonly-queue/main/pr-twelve-${base}`,
		])
			assert.equal(
				await refuse({
					...decisionInput,
					ref: other,
					runs: [greenRun()],
					reads: happyReads(),
				}),
				"the merge-queue branch is not readable",
				other,
			);
		for (const [baseSha, reason] of [
			["c".repeat(40), "the branch's base does not match the event"],
			["", "the branch's base does not match the event"],
			["not-a-sha", "the branch's base does not match the event"],
		] as const)
			assert.equal(
				await refuse({
					...decisionInput,
					baseSha,
					runs: [greenRun()],
					reads: happyReads(),
				}),
				reason,
				baseSha,
			);
		assert.equal(
			await refuse({
				...decisionInput,
				ref: `refs/heads/gh-readonly-queue/main/pr-12-${"c".repeat(40)}`,
				runs: [greenRun()],
				reads: happyReads(),
			}),
			"the branch's base does not match the event",
		);
		assert.equal(
			await refuse({
				...decisionInput,
				headSha: "not-a-sha",
				runs: [greenRun()],
				reads: happyReads(),
			}),
			"the merge-group head commit is not known",
		);
		assert.equal(
			await refuse({
				...decisionInput,
				runs: [greenRun()],
				reads: happyReads({
					commit: async () => undefined,
				}),
			}),
			AWAITING_EVIDENCE_REASON,
		);
		assert.equal(
			await refuse({
				...decisionInput,
				runs: [greenRun()],
				reads: happyReads({
					commit: async (sha) =>
						sha === mergeHead
							? { commit: {}, parents: [{ sha: base }] }
							: sha === prHead
								? { commit: { tree: { sha: tree } } }
								: undefined,
				}),
			}),
			"the merge-group head commit has no tree",
		);
		assert.equal(
			await refuse({
				...decisionInput,
				runs: [greenRun()],
				reads: happyReads({
					commit: async (sha) =>
						sha === mergeHead
							? {
									commit: { tree: { sha: tree } },
									parents: [{ sha: "c".repeat(40) }],
								}
							: sha === prHead
								? { commit: { tree: { sha: tree } } }
								: undefined,
				}),
			}),
			"the merge group's first parent is not the entry's base",
		);
		assert.equal(
			await refuse({
				...decisionInput,
				runs: [greenRun()],
				reads: happyReads({
					pull: async () => undefined,
				}),
			}),
			"pull request 12 could not be read",
		);
		assert.equal(
			await refuse({
				...decisionInput,
				runs: [greenRun()],
				reads: happyReads({
					pull: async () => ({
						number: 13,
						head: { sha: prHead, repo: { full_name: repo } },
						base: { ref: "main", sha: base },
					}),
				}),
			}),
			"pull request 12 could not be read",
		);
		for (const [pull, reason] of [
			[
				{
					number: 12,
					head: { sha: prHead, repo: { full_name: repo } },
					base: { ref: "develop", sha: base },
				},
				"the pull request is not based on this entry's base",
			],
			[
				{
					number: 12,
					head: { sha: prHead, repo: { full_name: repo } },
					base: { ref: "main", sha: "c".repeat(40) },
				},
				"the pull request is not based on this entry's base",
			],
			[
				{
					number: 12,
					head: { sha: "short", repo: { full_name: repo } },
					base: { ref: "main", sha: base },
				},
				"the pull request's head commit is not known",
			],
			[
				{
					number: 12,
					head: { sha: prHead, repo: { full_name: "someone/fork" } },
					base: { ref: "main", sha: base },
				},
				"the pull request's head is in another repository",
			],
		] as const)
			assert.equal(
				await refuse({
					...decisionInput,
					runs: [greenRun()],
					reads: happyReads({
						pull: async () => pull,
					}),
				}),
				reason,
				JSON.stringify(pull),
			);
	});

	it("counts only a green run of this workflow, bound to this entry", async () => {
		const noRun =
			"no green PR Fabric run tested this pull request's current head";
		for (const [over, label] of [
			[{ event: "push" }, "another event"],
			[{ status: "in_progress" }, "an unfinished run"],
			[{ conclusion: "failure" }, "a failed run"],
			[{ path: ".github/workflows/other.yml" }, "another workflow"],
			[{ repository: { full_name: "someone/fork" } }, "a fork's run"],
			[{ head_repository: { full_name: "someone/fork" } }, "a fork head"],
			[{ pull_requests: [] }, "an unassociated run"],
			[{ pull_requests: [{ number: 13 }] }, "another pull request's run"],
			[{ head_sha: "a".repeat(40) }, "a stale head"],
			[{ id: 0 }, "no id"],
			[{ id: -1 }, "a negative id"],
			[{ id: 1.5 }, "a fractional id"],
			[{ id: undefined }, "an id-less run"],
		] as const)
			assert.equal(
				await refuse({
					...decisionInput,
					runs: [greenRun(over)],
					reads: happyReads(),
				}),
				noRun,
				label,
			);
		assert.equal(
			await refuse({ ...decisionInput, runs: [], reads: happyReads() }),
			noRun,
		);
	});

	it("fails closed when a bound run's evidence cannot be read", async () => {
		assert.equal(
			await refuse({
				...decisionInput,
				runs: [greenRun()],
				reads: happyReads({
					commit: async (sha) =>
						sha === mergeHead
							? { commit: { tree: { sha: tree } }, parents: [{ sha: base }] }
							: undefined,
				}),
			}),
			AWAITING_EVIDENCE_REASON,
		);
		assert.equal(
			await refuse({
				...decisionInput,
				runs: [greenRun()],
				reads: happyReads({
					commit: async (sha) =>
						sha === mergeHead
							? { commit: { tree: { sha: tree } }, parents: [{ sha: base }] }
							: { commit: {} },
				}),
			}),
			"the pull request's head commit has no tree",
		);
		assert.equal(
			await refuse({
				...decisionInput,
				runs: [greenRun()],
				reads: happyReads({
					mergeBase: async () => undefined,
				}),
			}),
			"the ancestry of the pull request could not be read",
		);
	});

	it("scans past a rejected green run to a later verified one", async () => {
		const otherTree = greenRun({
			id: 54,
			head_sha: "a".repeat(40),
		});
		const decision = await decidePrFabricReuse({
			...decisionInput,
			runs: [otherTree, greenRun({ id: 56 })],
			reads: happyReads(),
		});
		assert.equal(decision.reuse, true);
		assert.equal(decision.runId, 56);
		const wrongTree = greenRun({ id: 54 });
		const refused = await decidePrFabricReuse({
			...decisionInput,
			runs: [wrongTree, greenRun({ id: 56 })],
			reads: happyReads({
				commit: async (sha) =>
					sha === mergeHead
						? { commit: { tree: { sha: tree } }, parents: [{ sha: base }] }
						: { commit: { tree: { sha: "9".repeat(40) } } },
			}),
		});
		assert.equal(refused.reuse, false);
		assert.equal(
			refused.reason,
			"no green PR Fabric run tested this tree with the base contained in its head",
		);
		const diverged = await decidePrFabricReuse({
			...decisionInput,
			runs: [greenRun()],
			reads: happyReads({ mergeBase: async () => "a".repeat(40) }),
		});
		assert.equal(diverged.reuse, false);
		assert.equal(
			diverged.reason,
			"no green PR Fabric run tested this tree with the base contained in its head",
		);
	});

	it("reuses a successful pull request only when its route ran", async () => {
		const skippedRoute: RunJob = {
			name: ROUTE_JOB_NAME,
			status: "completed",
			conclusion: "skipped",
		};
		const noRun =
			"no green PR Fabric run tested this pull request's current head";
		const unread = "the execution of run 55 could not be read";
		const decide = (reads: Partial<PrFabricReads>) =>
			decidePrFabricReuse({
				...decisionInput,
				runs: [greenRun()],
				reads: happyReads(reads),
			});
		const byRoute = await decide({
			jobs: async () => [routeSuccess()],
			artifacts: async () => [],
		});
		assert.equal(byRoute.reuse, true);
		assert.equal(byRoute.runId, 55);
		const byArtifact = await decide({
			jobs: async () => [skippedRoute],
			artifacts: async () => [testedArtifact()],
		});
		assert.equal(byArtifact.reuse, true);
		const neither = await decide({
			jobs: async () => [skippedRoute],
			artifacts: async () => [],
		});
		assert.equal(neither.reuse, false);
		assert.equal(neither.reason, noRun);
		const expiredOnly = await decide({
			jobs: async () => [skippedRoute],
			artifacts: async () => [testedArtifact({ expired: true })],
		});
		assert.equal(expiredOnly.reuse, false);
		assert.equal(expiredOnly.reason, noRun);
		const otherJob = await decide({
			jobs: async () => [
				{ name: "PR impact gate", status: "completed", conclusion: "success" },
			],
			artifacts: async () => [{ name: "pr-fabric-tested" }],
		});
		assert.equal(otherJob.reuse, false);
		assert.equal(otherJob.reason, noRun);
		const unreadable = await decide({
			jobs: async () => undefined,
			artifacts: async () => undefined,
		});
		assert.equal(unreadable.reuse, false);
		assert.equal(unreadable.reason, unread);
		const jobsDown = await decide({
			jobs: async () => undefined,
			artifacts: async () => [],
		});
		assert.equal(jobsDown.reuse, false);
		assert.equal(jobsDown.reason, unread);
		const artifactsDown = await decide({
			jobs: async () => [skippedRoute],
			artifacts: async () => undefined,
		});
		assert.equal(artifactsDown.reuse, false);
		assert.equal(artifactsDown.reason, unread);
		let artifactsRead = false;
		const routeAlone = await decide({
			jobs: async () => [routeSuccess()],
			artifacts: async () => {
				artifactsRead = true;
				return [];
			},
		});
		assert.equal(routeAlone.reuse, true);
		assert.equal(artifactsRead, false);
		const later = await decidePrFabricReuse({
			...decisionInput,
			runs: [greenRun({ id: 40 }), greenRun({ id: 56 })],
			reads: happyReads({
				jobs: async (runId) =>
					runId === 56 ? [routeSuccess()] : [skippedRoute],
				artifacts: async () => [],
			}),
		});
		assert.equal(later.reuse, true);
		assert.equal(later.runId, 56);
	});
});

const okJson =
	(body: GithubAnswer): FetchJson =>
	async () => ({
		ok: true,
		status: 200,
		json: async () => body,
	});

describe("the evidence fetch", () => {
	it("reads the workflow's green pull-request runs, newest first", async () => {
		const urls: string[] = [];
		const runs = [greenRun()];
		const fetched = await fetchPullRequestRuns({
			apiUrl: "https://api.github.com",
			repository: repo,
			token: "token",
			workflowBasename: "hobo-ci.yml",
			fetch: async (url) => {
				urls.push(url);
				return {
					ok: true,
					status: 200,
					json: async () => ({ workflow_runs: runs }),
				};
			},
		});
		assert.deepEqual(fetched, runs);
		assert.deepEqual(urls, [
			`https://api.github.com/repos/${repo}/actions/workflows/hobo-ci.yml/runs?event=pull_request&status=success&per_page=30`,
		]);
	});

	it("is nothing when the read fails or the answer is not a list", async () => {
		const options = {
			apiUrl: "https://api.github.com",
			repository: repo,
			token: "token",
			workflowBasename: "hobo-ci.yml",
		};
		for (const fetchJson of [
			async () => ({ ok: false, status: 403, json: async () => ({}) }),
			async () => {
				throw new Error("offline");
			},
			okJson({ workflow_runs: "nope" }),
			okJson({}),
		])
			assert.equal(
				await fetchPullRequestRuns({ ...options, fetch: fetchJson }),
				undefined,
			);
		assert.equal(
			await fetchPullRequestRuns({ ...options, token: "", fetch: okJson({}) }),
			undefined,
		);
	});

	it("reads commits, the pull request, and the compare through the same paths", async () => {
		const urls: string[] = [];
		const commit = {
			commit: { tree: { sha: tree } },
			parents: [{ sha: base }],
		};
		const pull = {
			number: 12,
			head: { sha: prHead, repo: { full_name: repo } },
			base: { ref: "main", sha: base },
		};
		const reads = prFabricReads({
			apiUrl: "https://api.github.com/",
			repository: repo,
			token: "token",
			entryBase: base,
			fetch: okJsonWithUrls(urls, {
				[`/repos/${repo}/commits/${prHead}`]: commit,
				[`/repos/${repo}/pulls/12`]: pull,
				[`/repos/${repo}/compare/${base}...${prHead}`]: {
					merge_base_commit: { sha: base },
				},
			}),
		});
		assert.deepEqual(await reads.commit(prHead), commit);
		assert.deepEqual(await reads.pull(12), pull);
		assert.equal(await reads.mergeBase(prHead), base);
		assert.deepEqual(urls, [
			`https://api.github.com/repos/${repo}/commits/${prHead}`,
			`https://api.github.com/repos/${repo}/pulls/12`,
			`https://api.github.com/repos/${repo}/compare/${base}...${prHead}`,
		]);
	});

	it("answers nothing for a failing read or a malformed merge base", async () => {
		const failing: FetchJson = async () => ({
			ok: false,
			status: 500,
			json: async () => ({}),
		});
		const reads = prFabricReads({
			apiUrl: "https://api.github.com",
			repository: repo,
			token: "token",
			entryBase: base,
			fetch: failing,
		});
		assert.equal(await reads.commit(prHead), undefined);
		assert.equal(await reads.pull(12), undefined);
		assert.equal(await reads.mergeBase(prHead), undefined);
		const malformed = prFabricReads({
			apiUrl: "https://api.github.com",
			repository: repo,
			token: "token",
			entryBase: base,
			fetch: okJson({ merge_base_commit: { sha: "short" } }),
		});
		assert.equal(await malformed.mergeBase(prHead), undefined);
	});

	it("reads the route job and the tested artifact through the jobs and artifacts APIs", async () => {
		const urls: string[] = [];
		const reads = prFabricReads({
			apiUrl: "https://api.github.com/",
			repository: repo,
			token: "token",
			entryBase: base,
			fetch: okJsonWithUrls(urls, {
				[`/repos/${repo}/actions/runs/55/jobs?filter=latest&per_page=100`]: {
					jobs: [routeSuccess()],
				},
				[`/repos/${repo}/actions/runs/55/artifacts?per_page=100`]: {
					artifacts: [testedArtifact({ expired: false })],
				},
			}),
		});
		assert.deepEqual(await reads.jobs(55), [routeSuccess()]);
		assert.deepEqual(await reads.artifacts(55), [
			testedArtifact({ expired: false }),
		]);
		assert.equal(await reads.jobs(0), undefined);
		assert.equal(await reads.artifacts(Number.NaN), undefined);
		assert.deepEqual(urls, [
			`https://api.github.com/repos/${repo}/actions/runs/55/jobs?filter=latest&per_page=100`,
			`https://api.github.com/repos/${repo}/actions/runs/55/artifacts?per_page=100`,
		]);
		const failing = prFabricReads({
			apiUrl: "https://api.github.com",
			repository: repo,
			token: "token",
			entryBase: base,
			fetch: async () => ({ ok: false, status: 500, json: async () => ({}) }),
		});
		assert.equal(await failing.jobs(55), undefined);
		assert.equal(await failing.artifacts(55), undefined);
		const unusable = prFabricReads({
			apiUrl: "https://api.github.com",
			repository: repo,
			token: "",
			entryBase: base,
			fetch: async () => assert.fail("no fetch without a token"),
		});
		assert.equal(await unusable.jobs(55), undefined);
		assert.equal(await unusable.artifacts(55), undefined);
	});
});

function okJsonWithUrls(
	urls: string[],
	answers: Readonly<Record<string, GithubAnswer>>,
): FetchJson {
	return async (url) => {
		urls.push(url);
		const path = url.replace("https://api.github.com", "");
		const body = answers[path];
		if (body === undefined) throw new Error(`unexpected ${path}`);
		return { ok: true, status: 200, json: async () => body };
	};
}

const testedBase = "c".repeat(40);
const LIB = "packages/internal/core/fixture-lib";
const APP = "packages/internal/ui/fixture-app";
const OTHER = "packages/internal/data/fixture-other";

const fixtureGraph = (): WorkspaceGraph => {
	const dependencies = new Map<string, readonly string[]>([
		[LIB, []],
		[APP, [LIB]],
		[OTHER, []],
	]);
	return {
		exists: (path) =>
			[...dependencies.keys()].some((dir) => path === `${dir}/package.json`),
		packageOf: (path) =>
			[...dependencies.keys()].find((dir) => path.startsWith(`${dir}/`)),
		dependents: (dir) =>
			[...dependencies.entries()]
				.filter(([, deps]) => deps.includes(dir))
				.map(([dependent]) => dependent),
	};
};

const provenDelta: ProvenTreeDecision = {
	proven: true,
	reason: "proven-tree delta",
	base: "a".repeat(40),
	tree,
	testedBase,
	runId: 55,
	pr: 12,
};

const diffs = (
	group: Partial<CompareFiles>,
	drift: Partial<CompareFiles>,
	calls: string[] = [],
	rootFile: MergeGroupPathReads["rootFile"] = async () => undefined,
): MergeGroupPathReads => ({
	compare: async (from, to) => {
		calls.push(`${from}...${to}`);
		const answer =
			from === base && to === mergeHead
				? group
				: from === testedBase && to === base
					? drift
					: undefined;
		return answer === undefined
			? undefined
			: { aheadBy: 1, behindBy: 0, paths: [], complete: true, ...answer };
	},
	rootFile,
});

const decidePath = (
	reads: MergeGroupPathReads,
	over: Partial<Parameters<typeof decideMergeGroupPath>[0]> = {},
) =>
	decideMergeGroupPath({
		proven: provenDelta,
		baseSha: base,
		headSha: mergeHead,
		reads,
		graph: fixtureGraph,
		...over,
	});

describe("the merge-group path decision", () => {
	it("takes the fast path when main's new commits never reach the group's packages", async () => {
		const calls: string[] = [];
		const path = await decidePath(
			diffs(
				{ paths: [`${APP}/src/index.ts`] },
				{ aheadBy: 3, paths: [`${OTHER}/src/index.ts`, "docs/a.md"] },
				calls,
			),
		);
		assert.equal(path.path, "fast");
		assert.deepEqual(calls, [
			`${base}...${mergeHead}`,
			`${testedBase}...${base}`,
		]);
	});

	it("reruns everything when the PR run left no tested base to compare", async () => {
		const reads: MergeGroupPathReads = {
			compare: async () => assert.fail("no compare without a tested base"),
			rootFile: async () => assert.fail("no file read without a tested base"),
		};
		assert.deepEqual(
			await decidePath(reads, {
				proven: { proven: false, reason: "no green PR Fabric run" },
			}),
			{ path: "full", rule: "no-evidence", reason: "no green PR Fabric run" },
		);
		const missing: ProvenTreeDecision = { ...provenDelta, testedBase: "short" };
		assert.equal((await decidePath(reads, { proven: missing })).path, "full");
		assert.deepEqual(await decidePath(reads, { baseSha: "nope" }), {
			path: "full",
			rule: "no-evidence",
			reason: "the merge group's commits are not known",
		});
	});

	it("reruns everything when a diff cannot be read or the tested base left main", async () => {
		assert.deepEqual(
			await decidePath({
				compare: async () => undefined,
				rootFile: async () => undefined,
			}),
			{ path: "full", rule: "no-evidence", reason: "a diff could not be read" },
		);
		const diverged = await decidePath(
			diffs({ paths: [`${APP}/a.ts`] }, { behindBy: 2, paths: [] }),
		);
		assert.equal(diverged.path, "full");
		assert.equal(
			diverged.path === "full" ? diverged.rule : "",
			"tested-base-drift",
		);
	});

	it("reruns everything for shared inputs, overlap, drift and cut-short diffs", async () => {
		const rule = async (
			group: Partial<CompareFiles>,
			drift: Partial<CompareFiles>,
		) => {
			const path = await decidePath(diffs(group, drift));
			return path.path === "full" ? path.rule : "fast";
		};
		assert.equal(
			await rule({ paths: ["pnpm-lock.yaml", `${APP}/package.json`] }, {}),
			"shared-input",
		);
		assert.equal(
			await rule({ paths: [".github/workflows/hobo-ci.yml"] }, {}),
			"shared-input",
		);
		assert.equal(
			await rule({ paths: [`${APP}/a.ts`] }, { paths: [`${LIB}/a.ts`] }),
			"dependency-overlap",
		);
		assert.equal(
			await rule({ paths: [`${APP}/a.ts`] }, { aheadBy: 31, paths: [] }),
			"tested-base-drift",
		);
		assert.equal(
			await rule({ paths: [`${APP}/a.ts`], complete: false }, {}),
			"incomplete-diff",
		);
	});

	it("reads changed root config at the tested base and the merge group's base", async () => {
		const reads: string[] = [];
		const scripts = (extra: string) =>
			JSON.stringify({ name: "hobo", scripts: { lint: extra } });
		const path = await decidePath(
			diffs(
				{ paths: [`${APP}/a.ts`] },
				{ paths: ["package.json"] },
				[],
				async (file, sha) => {
					reads.push(`${file}@${sha}`);
					return scripts(sha === testedBase ? "old" : "new");
				},
			),
		);
		assert.equal(path.path, "fast");
		assert.deepEqual(reads, [
			`package.json@${testedBase}`,
			`package.json@${base}`,
		]);
		const unread = await decidePath(
			diffs({ paths: [`${APP}/a.ts`] }, { paths: ["package.json"] }),
		);
		assert.equal(unread.path, "full");
	});

	it("reruns everything when the workspace graph cannot be built", async () => {
		const path = await decidePath(
			diffs({ paths: [`${APP}/a.ts`] }, { paths: [`${OTHER}/a.ts`] }),
			{
				graph: () => {
					throw new Error("no workspace");
				},
			},
		);
		assert.deepEqual(path, {
			path: "full",
			rule: "no-evidence",
			reason: "the classifier could not run: no workspace",
		});
	});
});

describe("the merge-group diff reads", () => {
	it("lists every path of a compare, renamed sources included", async () => {
		const urls: string[] = [];
		const reads = mergeGroupPathReads({
			apiUrl: "https://api.github.com/",
			repository: repo,
			token: "token",
			fetch: async (url) => {
				urls.push(url);
				return {
					ok: true,
					status: 200,
					json: async () => ({
						ahead_by: 2,
						behind_by: 0,
						files: [
							{ filename: `${APP}/b.ts`, previous_filename: `${LIB}/a.ts` },
							{ filename: "README.md" },
						],
					}),
				};
			},
		});
		assert.deepEqual(await reads.compare(base, mergeHead), {
			aheadBy: 2,
			behindBy: 0,
			paths: [`${APP}/b.ts`, `${LIB}/a.ts`, "README.md"],
			complete: true,
		});
		assert.deepEqual(urls, [
			`https://api.github.com/repos/${repo}/compare/${base}...${mergeHead}`,
		]);
	});

	it("marks a compare at GitHub's file limit as cut short", async () => {
		const reads = mergeGroupPathReads({
			apiUrl: "https://api.github.com",
			repository: repo,
			token: "token",
			fetch: async () => ({
				ok: true,
				status: 200,
				json: async () => ({
					ahead_by: 1,
					behind_by: 0,
					files: Array.from({ length: 300 }, (_, index) => ({
						filename: `docs/${index}.md`,
					})),
				}),
			}),
		});
		assert.equal((await reads.compare(base, mergeHead))?.complete, false);
	});

	it("decodes a root file from the contents API", async () => {
		const urls: string[] = [];
		const text = '{"name":"hobo"}\n';
		const reads = mergeGroupPathReads({
			apiUrl: "https://api.github.com",
			repository: repo,
			token: "token",
			fetch: async (url) => {
				urls.push(url);
				return {
					ok: true,
					status: 200,
					json: async () => ({
						encoding: "base64",
						content: Buffer.from(text).toString("base64"),
					}),
				};
			},
		});
		assert.equal(await reads.rootFile("package.json", base), text);
		assert.deepEqual(urls, [
			`https://api.github.com/repos/${repo}/contents/package.json?ref=${base}`,
		]);
	});

	it("answers nothing for a failed, malformed, or unusable read", async () => {
		const failing = mergeGroupPathReads({
			apiUrl: "https://api.github.com",
			repository: repo,
			token: "token",
			fetch: async () => ({ ok: false, status: 404, json: async () => ({}) }),
		});
		assert.equal(await failing.compare(base, mergeHead), undefined);
		assert.equal(await failing.rootFile("turbo.json", base), undefined);
		const malformed = mergeGroupPathReads({
			apiUrl: "https://api.github.com",
			repository: repo,
			token: "token",
			fetch: async () => ({
				ok: true,
				status: 200,
				json: async () => ({ ahead_by: 1, behind_by: 0, files: [{}] }),
			}),
		});
		assert.equal(await malformed.compare(base, mergeHead), undefined);
		assert.equal(await malformed.rootFile("mise.toml", base), undefined);
		const unusable = mergeGroupPathReads({
			apiUrl: "https://api.github.com",
			repository: repo,
			token: "",
			fetch: async () => assert.fail("no fetch without a token"),
		});
		assert.equal(await unusable.compare(base, mergeHead), undefined);
		assert.equal(await failing.compare("short", mergeHead), undefined);
		assert.equal(await failing.rootFile("package.json", "short"), undefined);
	});
});

describe("the route job entry point", () => {
	it("published PR evidence only yields a lane checkpoint when the API returns one valid record", async (test) => {
		const tested = "a".repeat(40);
		const checkpoint = `pr-fabric-lanes-v1-${tested}-${"1".repeat(64)}-101`;
		const testedName = prFabricTestedArtifactName(tested, tree);
		const directory = mkdtempSync(join(tmpdir(), "hobo-pr-fabric-evidence-"));
		try {
			for (const scenario of [
				"valid",
				"missing",
				"expired",
				"duplicate",
				"failed",
				"cancelled",
				"different-tree",
				"unavailable",
				"invalid-json",
			]) {
				const output = join(directory, scenario);
				const run = greenRun({
					conclusion:
						scenario === "failed"
							? "failure"
							: scenario === "cancelled"
								? "cancelled"
								: "success",
				});
				const artifacts = [{ name: testedName, expired: false }];
				if (scenario !== "missing")
					artifacts.push({ name: checkpoint, expired: scenario === "expired" });
				if (scenario === "duplicate")
					artifacts.push({ name: checkpoint, expired: false });
				const fetch = test.mock.method(
					globalThis,
					"fetch",
					async (url: string) => {
						const path = new URL(url).pathname;
						const prefix = `/repos/${repo}`;
						switch (path) {
							case `${prefix}/pulls/12`:
								return Response.json({
									number: 12,
									head: { sha: prHead, repo: { full_name: repo } },
									base: { ref: "main" },
								});
							case `${prefix}/actions/workflows/hobo-ci.yml/runs`:
								return Response.json({ workflow_runs: [run] });
							case `${prefix}/actions/runs/55/artifacts`:
								if (scenario === "unavailable")
									return new Response(null, { status: 503 });
								if (scenario === "invalid-json")
									return new Response("{", { status: 200 });
								return Response.json({ artifacts });
							case `${prefix}/commits/${tested}`:
								return Response.json({
									commit: {
										tree: { sha: scenario === "different-tree" ? base : tree },
									},
									parents: [{ sha: base }, { sha: prHead }],
								});
							case `${prefix}/compare/${base}...${base}`:
								return Response.json({ merge_base_commit: { sha: base } });
							default:
								return new Response(null, { status: 404 });
						}
					},
				);
				try {
					await main(
						{
							GITHUB_EVENT_NAME: "merge_group",
							GITHUB_REF: ref,
							GITHUB_REPOSITORY: repo,
							BASE_SHA: base,
							GITHUB_TOKEN: "local-fixture",
							GITHUB_OUTPUT: output,
						},
						true,
					);
					const published = readFileSync(output, "utf8");
					assert.equal(
						published.includes(`proven-lanes=${checkpoint}\n`),
						scenario === "valid",
						scenario,
					);
					assert.equal(
						published.includes(`proven-base=${tested}\n`),
						["valid", "missing", "expired", "duplicate"].includes(scenario),
						scenario,
					);
				} finally {
					fetch.mock.restore();
				}
			}
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("never fails the job and writes its outputs", async () => {
		const directory = mkdtempSync(join(tmpdir(), "hobo-pr-fabric-main-"));
		try {
			const output = join(directory, "output");
			const decision = await main({
				GITHUB_EVENT_NAME: "merge_group",
				GITHUB_REF: ref,
				GITHUB_REPOSITORY: repo,
				BASE_SHA: base,
				HEAD_SHA: mergeHead,
				GITHUB_OUTPUT: output,
			});
			assert.equal(decision.reuse, false);
			assert.equal(decision.reason, UNREAD_RUNS_REASON);
			assert.equal(
				readFileSync(output, "utf8"),
				"reuse=false\nreuse-run=\nproven-base=\nproven-tree=\nproven-run=\nproven-pr=\nsmoke=false\n",
			);
		} finally {
			rmSync(directory, { recursive: true, force: true });
		}
	});

	it("stops before any GitHub read when the event or branch is not a merge entry", async () => {
		const decision = await main({
			GITHUB_EVENT_NAME: "push",
			GITHUB_REF: "refs/heads/main",
			GITHUB_REPOSITORY: repo,
		});
		assert.equal(decision.reuse, false);
		assert.equal(
			decision.reason === UNREAD_RUNS_REASON,
			false,
			"no evidence fetch happened",
		);
	});
});
