import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, it } from "node:test";
import {
	BATCH_WAVE_LIMIT,
	batchJobCount,
	divertSaturatedPrBatch,
	type EqualCapacityPool,
	type ExternalCandidate,
	externalCandidates,
	type JsonValue,
	PROVIDER_LEDGER_KIND,
	type PrepaidObserver,
	pickEqualCapacityPool,
	providerLedgerObserver,
	readBatchDemand,
	selfHostedLadder,
	trafficSample,
} from "../ci/route-runner.mts";

import { directValidationRunner } from "../ci/validation-fallback.mts";
import { withFields } from "./support/json-overlay.ts";

const NOW = Date.parse("2026-11-10T18:00:00Z");
const LIMITS = { maxWaitSeconds: 120, maxQueued: 4 };

const pool = (
	label: string,
	freeSlots: number,
	id = label,
	tier: EqualCapacityPool["tier"] = "fleet",
): EqualCapacityPool => ({
	id,
	label,
	tier,
	freeSlots,
	reason: `${label} has ${freeSlots}`,
});

const expectedWeighted = (
	runId: string,
	ordered: readonly EqualCapacityPool[],
): string | undefined => {
	const eligible = ordered.filter((entry) => entry.freeSlots > 0);
	if (eligible.length === 0) return undefined;
	const total = eligible.reduce((sum, entry) => sum + entry.freeSlots, 0);
	let ticket = Math.floor(trafficSample(runId, "equal-capacity") * total);
	if (ticket >= total) ticket = total - 1;
	let seen = 0;
	for (const entry of eligible) {
		seen += entry.freeSlots;
		if (ticket < seen) return entry.label;
	}
	return eligible.at(-1)?.label;
};

describe("pickEqualCapacityPool", () => {
	it("returns undefined when every pool has zero free slots", () => {
		assert.equal(
			pickEqualCapacityPool(
				[pool("boat", 0), pool("hobo-trunk", 0), pool("hobo-agent37", 0)],
				"1",
			),
			undefined,
		);
	});

	it("picks the only pool with free slots, regardless of input order", () => {
		const variants = [
			[pool("boat", 0), pool("hobo-trunk", 2), pool("hobo-agent37", 0)],
			[pool("hobo-agent37", 0), pool("boat", 0), pool("hobo-trunk", 2)],
			[pool("hobo-trunk", 2), pool("boat", 0)],
		];
		for (const pools of variants)
			assert.equal(pickEqualCapacityPool(pools, "run-1")?.label, "hobo-trunk");
	});

	it("matches a capacity-weighted ticket on a stable label order", () => {
		const pools = [
			pool("boat", 2),
			pool("hobo-trunk", 6),
			pool("hobo-agent37", 2),
		];
		const ordered = [...pools].sort((left, right) =>
			left.label < right.label ? -1 : left.label > right.label ? 1 : 0,
		);
		for (const runId of ["1", "2", "99", "abc", "run-400", "r-7", "r-8"]) {
			const want = expectedWeighted(runId, ordered);
			assert.equal(pickEqualCapacityPool(pools, runId)?.label, want);
			assert.equal(
				pickEqualCapacityPool([...pools].reverse(), runId)?.label,
				want,
			);
		}
	});

	it("treats equal weights fairly across run ids instead of a fixed order", () => {
		const pools = [
			pool("boat", 1),
			pool("hobo-trunk", 1),
			pool("hobo-local-host", 1),
			pool("hobo-agent37", 1),
		];
		const seen = new Set<string>();
		for (let index = 0; index < 200; index += 1) {
			const chosen = pickEqualCapacityPool(pools, `spread-${index}`);
			if (chosen) seen.add(chosen.label);
		}
		assert.deepEqual([...seen].sort(), [
			"boat",
			"hobo-agent37",
			"hobo-local-host",
			"hobo-trunk",
		]);
	});
});

const runnerPage = (
	...entries: readonly { label: string; idle: number; busy?: number }[]
): JsonValue => {
	const runners: JsonValue[] = [];
	for (const entry of entries) {
		for (let index = 0; index < entry.idle; index += 1)
			runners.push({
				id: runners.length + 1,
				status: "online",
				busy: false,
				labels: [{ name: entry.label }],
			});
		for (let index = 0; index < (entry.busy ?? 0); index += 1)
			runners.push({
				id: runners.length + 1,
				status: "online",
				busy: true,
				labels: [{ name: entry.label }],
			});
	}
	return { total_count: runners.length, runners };
};

const timelyJobs = (labels: readonly string[]) => {
	const jobs: JsonValue[] = [];
	const runId = 21;
	let jobId = 20;
	for (const label of labels) {
		for (let index = 0; index < 2; index += 1) {
			jobId += 1;
			jobs.push({
				id: jobId,
				run_id: runId,
				labels: [label],
				runner_name: `${label}-runner`,
				created_at: new Date(NOW - 180_000).toISOString(),
				started_at: new Date(NOW - 175_000).toISOString(),
				completed_at: new Date(NOW - 60_000).toISOString(),
				status: "completed",
				conclusion: "success",
			});
		}
	}
	return {
		jobs,
		runs: [
			{
				id: runId,
				status: "completed",
				conclusion: "success",
				created_at: new Date(NOW - 180_000).toISOString(),
				updated_at: new Date(NOW - 60_000).toISOString(),
			},
		],
	};
};

const failedAtStart = (
	label: string,
	count: number,
	baseId = 90,
	runId = 90,
): JsonValue[] =>
	Array.from({ length: count }, (_, index) => ({
		id: baseId + index,
		run_id: runId,
		labels: [label],
		runner_name: `${label}-runner`,
		created_at: new Date(NOW - 50_000).toISOString(),
		started_at: new Date(NOW - 49_000).toISOString(),
		completed_at: new Date(NOW - 40_000).toISOString(),
		status: "completed",
		conclusion: "failure",
	}));

const readQueue = (page: JsonValue, jobs: readonly JsonValue[]) => {
	const runs = jobs.map((job) => {
		const row = job as {
			run_id: number;
			created_at?: string;
			completed_at?: string;
			conclusion?: string;
		};
		return {
			id: row.run_id,
			status: "completed",
			conclusion: row.conclusion ?? "success",
			created_at: row.created_at ?? new Date(NOW - 180_000).toISOString(),
			updated_at: row.completed_at ?? new Date(NOW - 60_000).toISOString(),
		};
	});
	return async (path: string): Promise<JsonValue> => {
		if (path.includes("/runners")) return page;
		const jobMatch = path.match(/\/runs\/(\d+)\/jobs/u);
		if (jobMatch) {
			const runId = Number(jobMatch[1]);
			return {
				jobs: jobs.filter((job) => {
					const row = job as { run_id: number };
					return row.run_id === runId;
				}),
			};
		}
		return { workflow_runs: runs };
	};
};

const boat: ExternalCandidate = {
	id: "integration:boat",
	provider: "boat",
	label: "boat",
	tier: "boat",
	basis: "prepaid-wallet",
	publicRepositories: true,
};

const agent37: ExternalCandidate = {
	id: "ci:hobo-agent37",
	provider: "agent37",
	label: "hobo-agent37",
	tier: "agent37",
	basis: "prepaid-wallet",
	publicRepositories: true,
	concurrency: 8,
};

describe("equal-capacity self-hosted selection", () => {
	it("gives a down pool zero share, and lets a registered idle pool with no pickup record yet take jobs", async () => {
		const jobs = [
			...timelyJobs(["hobo-trunk"]).jobs,
			...failedAtStart("boat", 2),
		];
		const downBoat = await selfHostedLadder({
			authorizePrepaid: async () => true,
			read: readQueue(
				runnerPage(
					{ label: "hobo-trunk", idle: 1 },
					{ label: "boat", idle: 4 },
				),
				jobs,
			),
			repository: "o/r",
			ownRunId: 99,
			now: () => NOW,
			fleetLabel: "hobo-trunk",
			candidates: [boat],
			limits: LIMITS,
			publicRepository: true,
			runId: "down",
			admitOnDemand: true,
		});
		assert.equal(downBoat?.runner, "hobo-trunk");
		assert.equal(downBoat?.tier, "fleet");
		assert.match(downBoat?.reason ?? "", /capacity chose hobo-trunk/u);

		const noRecord = await selfHostedLadder({
			authorizePrepaid: async () => true,
			read: readQueue(runnerPage({ label: "hobo-trunk", idle: 3 }), []),
			repository: "o/r",
			ownRunId: 99,
			now: () => NOW,
			fleetLabel: "hobo-trunk",
			candidates: [boat],
			limits: LIMITS,
			publicRepository: true,
			runId: "unproven",
			admitOnDemand: true,
		});
		assert.equal(noRecord?.runner, "hobo-trunk");
		assert.match(noRecord?.reason ?? "", /3 idle runner/u);

		const noRunners = await selfHostedLadder({
			authorizePrepaid: async () => true,
			read: readQueue(runnerPage(), []),
			repository: "o/r",
			ownRunId: 99,
			now: () => NOW,
			fleetLabel: "hobo-trunk",
			candidates: [boat],
			limits: LIMITS,
			publicRepository: true,
			runId: "none",
		});
		assert.equal(noRunners, undefined);
	});

	it("does not stall when Boat is down if another healthy pool has slots", async () => {
		const healthy = timelyJobs(["hobo-trunk"]);
		const jobs = [...healthy.jobs, ...failedAtStart("boat", 2)];
		const decision = await selfHostedLadder({
			authorizePrepaid: async () => true,
			read: readQueue(
				runnerPage(
					{ label: "hobo-trunk", idle: 2 },
					{ label: "boat", idle: 3 },
				),
				jobs,
			),
			repository: "o/r",
			ownRunId: 99,
			now: () => NOW,
			fleetLabel: "hobo-trunk",
			candidates: [boat],
			limits: LIMITS,
			publicRepository: true,
			runId: "boat-down",
			admitOnDemand: true,
		});
		assert.equal(decision?.runner, "hobo-trunk");
		assert.notEqual(decision?.runner, "boat");
	});

	it("returns no pool when every registered pool is down, including Boat", async () => {
		const jobs = [
			...failedAtStart("boat", 2, 90, 80),
			...failedAtStart("hobo-trunk", 2, 92, 80),
			...failedAtStart("hobo-agent37", 2, 94, 80),
		];
		const decision = await selfHostedLadder({
			authorizePrepaid: async () => true,
			read: readQueue(
				runnerPage(
					{ label: "hobo-trunk", idle: 2 },
					{ label: "boat", idle: 2 },
					{ label: "hobo-agent37", idle: 2 },
				),
				jobs,
			),
			repository: "o/r",
			ownRunId: 99,
			now: () => NOW,
			fleetLabel: "hobo-trunk",
			candidates: [boat, agent37],
			limits: LIMITS,
			publicRepository: true,
			runId: "all-down",
			admitOnDemand: true,
		});
		assert.equal(decision, undefined);
	});

	it("scores the free pools as equals by free slots, and the prepaid pools (Agent37, Boat) as equals only when no free pool has a slot", async () => {
		const labels = ["hobo-trunk", "hobo-local-host", "hobo-agent37", "boat"];
		const { jobs } = timelyJobs(labels);
		const sweep = async (freeIdle: number) => {
			const page = runnerPage(
				{ label: "hobo-trunk", idle: freeIdle },
				{ label: "hobo-local-host", idle: freeIdle },
				{ label: "hobo-agent37", idle: 1 },
				{ label: "boat", idle: 1 },
			);
			const seen = new Set<string>();
			for (let index = 0; index < 80; index += 1) {
				const decision = await selfHostedLadder({
					authorizePrepaid: async () => true,
					read: readQueue(page, jobs),
					repository: "o/r",
					ownRunId: 99,
					now: () => NOW,
					fleetLabel: "hobo-trunk",
					localLabel: "hobo-local-host",
					candidates: [boat, agent37],
					limits: LIMITS,
					publicRepository: true,
					runId: `equal-${index}`,
					admitOnDemand: true,
				});
				assert.ok(decision, `equal-${index} chose nothing`);
				seen.add(decision.runner);
				assert.match(decision.reason, /capacity chose /u);
			}
			return [...seen].sort();
		};
		assert.deepEqual(await sweep(1), ["hobo-local-host", "hobo-trunk"]);
		assert.deepEqual(await sweep(0), ["boat", "hobo-agent37"]);
	});

	it("does not let input order prefer Boat when another healthy pool has the same slots", async () => {
		const { jobs } = timelyJobs(["hobo-trunk", "boat"]);
		const page = runnerPage(
			{ label: "hobo-trunk", idle: 2 },
			{ label: "boat", idle: 2 },
		);
		const first = await selfHostedLadder({
			authorizePrepaid: async () => true,
			read: readQueue(page, jobs),
			repository: "o/r",
			ownRunId: 99,
			now: () => NOW,
			fleetLabel: "hobo-trunk",
			candidates: [boat],
			limits: LIMITS,
			publicRepository: true,
			runId: "order-a",
			admitOnDemand: true,
		});
		const second = await selfHostedLadder({
			authorizePrepaid: async () => true,
			read: readQueue(
				runnerPage(
					{ label: "boat", idle: 2 },
					{ label: "hobo-trunk", idle: 2 },
				),
				jobs,
			),
			repository: "o/r",
			ownRunId: 99,
			now: () => NOW,
			fleetLabel: "hobo-trunk",
			candidates: [boat],
			limits: LIMITS,
			publicRepository: true,
			runId: "order-a",
			admitOnDemand: true,
		});
		assert.equal(first?.runner, second?.runner);
	});
});

describe("batch fit while an idle alternative exists (2026-12-04 merge queue)", () => {
	const UNREADABLE = { message: "Resource not accessible by integration" };
	const FABRIC_BATCH_JOBS = 31;
	const mergeGroupLadder = (
		page: JsonValue,
		jobs: readonly JsonValue[],
		runId: string,
		batch?: { jobs: number; idleAlternative: boolean },
	) =>
		quietly(() =>
			selfHostedLadder({
				authorizePrepaid: async () => true,
				read: uniqueRuns(readQueue(page, jobs)),
				repository: "o/r",
				ownRunId: 99,
				now: () => NOW,
				fleetLabel: "hobo-trunk",
				peerPools: [{ label: "hobo", tier: "fleet" }],
				candidates: [],
				limits: LIMITS,
				publicRepository: true,
				runId,
				admitOnDemand: false,
				batch,
			}),
		);
	const uniqueRuns =
		(read: (path: string) => Promise<JsonValue>) =>
		async (path: string): Promise<JsonValue> => {
			const answer = await read(path);
			const runs = (answer as { workflow_runs?: { id: number }[] })
				.workflow_runs;
			return runs === undefined
				? answer
				: {
						workflow_runs: runs.filter(
							(run, index) =>
								runs.findIndex((other) => other.id === run.id) === index,
						),
					};
		};
	const waitingOn = (label: string, count: number): JsonValue[] =>
		Array.from({ length: count }, (_, index) => ({
			id: 500 + index,
			run_id: 21,
			labels: [label],
			runner_name: null,
			created_at: new Date(NOW - 20_000).toISOString(),
			status: "queued",
		}));
	const concurrentRuns = ["47347634697", "47347636907", "47347640401"];

	it("reproduces the incident: one assumed slot on an unreadable runner page wins every concurrent batch without the fit", async () => {
		const jobs = timelyJobs(["hobo-trunk", "hobo"]).jobs;
		for (const runId of concurrentRuns) {
			const { value } = await mergeGroupLadder(UNREADABLE, jobs, runId);
			assert.ok(value?.runner === "hobo" || value?.runner === "hobo-trunk");
			assert.match(value?.reason ?? "", /has 1 idle runner/u);
		}
	});

	it("sends no concurrent batch to a pool whose only slot is assumed when GitHub-hosted is idle", async () => {
		const jobs = timelyJobs(["hobo-trunk", "hobo"]).jobs;
		for (const runId of concurrentRuns) {
			const { value, lines } = await mergeGroupLadder(UNREADABLE, jobs, runId, {
				jobs: FABRIC_BATCH_JOBS,
				idleAlternative: true,
			});
			assert.equal(value, undefined);
			assert.equal(
				lines.filter((line) => /cannot absorb the batch/u.test(line)).length,
				2,
			);
		}
	});

	it("admits a pool whose verified idle runners absorb the batch within the wave limit", async () => {
		const slots = Math.ceil(FABRIC_BATCH_JOBS / BATCH_WAVE_LIMIT);
		const { value } = await mergeGroupLadder(
			runnerPage({ label: "hobo", idle: slots }),
			timelyJobs(["hobo"]).jobs,
			"roomy",
			{ jobs: FABRIC_BATCH_JOBS, idleAlternative: true },
		);
		assert.equal(value?.runner, "hobo");
		assert.doesNotMatch(value?.reason ?? "", /claimed by waiting jobs/u);
	});

	it("counts jobs already waiting on a label as claimed slots", async () => {
		const slots = Math.ceil(FABRIC_BATCH_JOBS / BATCH_WAVE_LIMIT);
		const { value, lines } = await mergeGroupLadder(
			runnerPage({ label: "hobo", idle: slots }),
			[...timelyJobs(["hobo"]).jobs, ...waitingOn("hobo", 2)],
			"claimed",
			{ jobs: FABRIC_BATCH_JOBS, idleAlternative: true },
		);
		assert.equal(value, undefined);
		assert.match(
			lines.join("\n"),
			/hobo cannot absorb the batch.*2 already claimed/u,
		);
	});

	it("counts batches deciding alongside this one against the same slots", async () => {
		const page = runnerPage({ label: "hobo", idle: 6 });
		const timely = timelyJobs(["hobo"]);
		const own = {
			id: 99,
			path: ".github/workflows/hobo-ci.yml",
			head_sha: "own",
			status: "in_progress",
			created_at: new Date(NOW - 5_000).toISOString(),
			updated_at: new Date(NOW - 5_000).toISOString(),
		};
		const ahead = [97, 98].map((id) => ({
			...own,
			id,
			head_sha: `ahead-${id}`,
			created_at: new Date(NOW - 10_000).toISOString(),
		}));
		const read = (runs: readonly JsonValue[]) => async (path: string) => {
			if (path.includes("/runners")) return page;
			const jobMatch = path.match(/\/runs\/(\d+)\/jobs/u);
			if (jobMatch)
				return {
					jobs: timely.jobs.filter(
						(job) => (job as { run_id: number }).run_id === Number(jobMatch[1]),
					),
				};
			return { workflow_runs: [...timely.runs, ...runs] };
		};
		const decide = (runs: readonly JsonValue[]) =>
			quietly(() =>
				selfHostedLadder({
					authorizePrepaid: async () => true,
					read: read(runs),
					repository: "o/r",
					ownRunId: 99,
					now: () => NOW,
					fleetLabel: "hobo",
					candidates: [],
					limits: LIMITS,
					publicRepository: true,
					runId: "burst",
					admitOnDemand: false,
					batch: { jobs: 12, idleAlternative: true },
				}),
			);
		assert.equal((await decide([own])).value?.runner, "hobo");
		const burst = await decide([own, ...ahead]);
		assert.equal(burst.value, undefined);
		assert.match(burst.lines.join("\n"), /36 job\(s\) from 3 batch\(es\)/u);
	});

	it("refuses one free slot for a 14-job batch while GitHub-hosted is busy (2026-12-05 run 47452986766)", async () => {
		const { value, lines } = await mergeGroupLadder(
			runnerPage({ label: "hobo", idle: 1 }),
			timelyJobs(["hobo"]).jobs,
			"47452986766",
			{ jobs: 14, idleAlternative: false },
		);
		assert.equal(value, undefined);
		assert.match(
			lines.join("\n"),
			/^hobo cannot absorb the batch: 1 free slot\(s\), 0 already claimed by waiting jobs, would take more than 2 waves for 14 job\(s\) from 1 batch\(es\)/mu,
		);
	});

	it("still admits a pool that absorbs the batch while GitHub-hosted is busy", async () => {
		const { value } = await mergeGroupLadder(
			runnerPage({ label: "hobo", idle: Math.ceil(14 / BATCH_WAVE_LIMIT) }),
			timelyJobs(["hobo"]).jobs,
			"busy-hosted",
			{ jobs: 14, idleAlternative: false },
		);
		assert.equal(value?.runner, "hobo");
	});

	it("refuses the assumed slot of an unreadable runner page while GitHub-hosted is busy", async () => {
		const { value } = await mergeGroupLadder(
			UNREADABLE,
			timelyJobs(["hobo-trunk", "hobo"]).jobs,
			"saturated",
			{ jobs: FABRIC_BATCH_JOBS, idleAlternative: false },
		);
		assert.equal(value, undefined);
	});

	it("reads batch demand as the most jobs a recent batch of the workflow ran, the route job and skipped jobs left out", async () => {
		const job = (name: string, labels: string[], conclusion: string) => ({
			name,
			labels,
			conclusion,
		});
		const fabric = [
			job("Route runners", ["ubuntu-24.04"], "success"),
			...Array.from({ length: 25 }, (_, index) =>
				job(`shard ${index}`, ["hobo"], "success"),
			),
			...Array.from({ length: 6 }, (_, index) =>
				job(`hosted ${index}`, ["ubuntu-24.04"], "success"),
			),
			job("relay", [], "skipped"),
			job("skipped lane", ["hobo"], "skipped"),
		];
		assert.equal(batchJobCount({ jobs: fabric }), 31);
		const jobsOf = new Map([
			[30, fabric.slice(0, 4)],
			[31, fabric],
			[99, [...fabric, ...fabric]],
		]);
		const asked: string[] = [];
		const read = async (path: string): Promise<JsonValue> => {
			asked.push(path);
			if (path.includes("/workflows/hobo-ci.yml/runs"))
				return {
					workflow_runs: [
						{ id: 99, event: "merge_group" },
						{ id: 31, event: "merge_group" },
						{ id: 30, event: "merge_group" },
						{ id: 29, event: "push" },
					],
				};
			const runId = Number(path.match(/\/runs\/(\d+)\/jobs/u)?.[1]);
			return { jobs: jobsOf.get(runId) ?? [] };
		};
		assert.equal(
			await readBatchDemand({
				read,
				repository: "o/r",
				workflow: "hobo-ci.yml",
				event: "merge_group",
				ownRunId: 99,
			}),
			31,
		);
		assert.match(asked[0] ?? "", /event=merge_group/u);
		assert.ok(!asked.some((path) => path.includes("/runs/29/")));
		assert.equal(
			await readBatchDemand({
				read: async () => ({ workflow_runs: [] }),
				repository: "o/r",
				workflow: "hobo-ci.yml",
				event: "merge_group",
				ownRunId: 99,
			}),
			undefined,
		);
	});
});

describe("saturated PR batch divert across every pool (2026-12-04 14:45)", () => {
	const config = readFileSync(
		join(import.meta.dirname, "../../.hobo/ci.json"),
		"utf8",
	);
	const candidates = externalCandidates(config, [
		{ labels: ["hobo-agent37"], runnerNamePrefix: "hobo-a37-", maxRunners: 8 },
		{ labels: ["hobo-arc"], runnerNamePrefix: "hobo-arc-", maxRunners: 4 },
	]);
	const metered = ["blacksmith-2vcpu-ubuntu-2404", "depot-ubuntu-24.04"];
	const ledger = providerLedgerObserver({
		now: () => NOW,
		readLedger: async () =>
			JSON.stringify({
				v: 1,
				kind: PROVIDER_LEDGER_KIND,
				month: new Date(NOW).toISOString().slice(0, 7),
				observedAtMs: NOW - 60_000,
				labels: Object.fromEntries(
					metered.map((label) => [
						label,
						{ minutes: 100, lastPickupAtMs: NOW - 3_600_000 },
					]),
				),
			}),
	});
	const failure = (label: string) => ({
		jobs: [{ labels: [label], conclusion: "failure" }],
	});
	it("excludes failed providers across runner sizes and falls through when remaining credit is unknown", async () => {
		const input = {
			repository: "o/r",
			ownRunId: 99,
			now: () => NOW,
			publicRepository: true,
			event: "pull_request",
			read: readQueue(
				runnerPage({ label: "boat", idle: 1 }),
				timelyJobs(["boat"]).jobs,
			),
		};
		assert.equal(
			await directValidationRunner(config, failure("relayrunner"), input),
			"boat",
		);
		assert.equal(
			await directValidationRunner(config, failure("boat-small"), input),
			undefined,
		);
		const replacement = await directValidationRunner(config, failure("boat"), {
			...input,
			observePrepaid: ledger,
		});
		assert.ok(replacement && metered.includes(replacement));
		assert.equal(
			await directValidationRunner(config, failure("boat"), {
				...input,
				observePrepaid: async () => ({
					minutesRemaining: 0,
					observedAtMs: NOW,
				}),
			}),
			undefined,
		);
	});
	it("keeps a merge group's recovery runner on pools whose measured health meets the committed tier", async () => {
		const mergeGroup = {
			repository: "o/r",
			ownRunId: 99,
			now: () => NOW,
			publicRepository: true,
			event: "merge_group",
		};
		const healthyBoat = readQueue(
			runnerPage({ label: "boat", idle: 1 }),
			timelyJobs(["boat"]).jobs,
		);
		assert.equal(
			await directValidationRunner(config, failure("relayrunner"), {
				...mergeGroup,
				read: healthyBoat,
			}),
			"boat",
		);
		assert.equal(
			await directValidationRunner(config, failure("boat"), {
				...mergeGroup,
				observePrepaid: ledger,
				read: healthyBoat,
			}),
			undefined,
		);
		const quietBoat = readQueue(runnerPage({ label: "boat", idle: 1 }), []);
		assert.equal(
			await directValidationRunner(config, failure("relayrunner"), {
				...mergeGroup,
				event: "pull_request",
				read: quietBoat,
			}),
			"boat",
		);
		assert.equal(
			await directValidationRunner(config, failure("relayrunner"), {
				...mergeGroup,
				read: quietBoat,
			}),
			undefined,
		);
		const slowBoat = readQueue(runnerPage({ label: "boat", idle: 1 }), [
			...timelyJobs(["boat"]).jobs.slice(0, 1),
			{
				id: 90,
				run_id: 22,
				labels: ["boat"],
				runner_name: "boat-runner",
				created_at: new Date(NOW - 900_000).toISOString(),
				started_at: new Date(NOW - 600_000).toISOString(),
				completed_at: new Date(NOW - 60_000).toISOString(),
				status: "completed",
				conclusion: "success",
			},
		]);
		assert.equal(
			await directValidationRunner(config, failure("relayrunner"), {
				...mergeGroup,
				read: slowBoat,
			}),
			undefined,
		);
		const permissive = JSON.stringify(
			withFields(JSON.parse(config), {
				runnerRouting: {
					...JSON.parse(config).runnerRouting,
					mergeGroup: { reusePrFabric: true, minPoolHealth: "unproven" },
				},
			}),
		);
		assert.equal(
			await directValidationRunner(permissive, failure("relayrunner"), {
				...mergeGroup,
				read: quietBoat,
			}),
			"boat",
		);
	});
	const job = (
		id: number,
		label: string,
		state: "queued" | "in_progress" | "completed",
		createdAgo: number,
		startedAgo?: number,
	): JsonValue => ({
		id,
		run_id: 40,
		labels: [label],
		status: state,
		conclusion: state === "completed" ? "success" : null,
		runner_name: startedAgo === undefined ? null : `${label}-runner`,
		created_at: new Date(NOW - createdAgo * 1000).toISOString(),
		started_at:
			startedAgo === undefined
				? null
				: new Date(NOW - startedAgo * 1000).toISOString(),
	});
	const live = (extra: readonly JsonValue[] = []): JsonValue[] => [
		...Array.from({ length: 20 }, (_, index) =>
			job(100 + index, "ubuntu-24.04", "in_progress", 400, 300),
		),
		...Array.from({ length: 39 }, (_, index) =>
			job(200 + index, "ubuntu-24.04", "queued", 308 - index),
		),
		...Array.from({ length: 3 }, (_, index) =>
			job(300 + index, "hobo", "in_progress", 160, 150),
		),
		...Array.from({ length: 6 }, (_, index) =>
			job(400 + index, "hobo", "queued", 98 - index),
		),
		...extra,
	];
	const read =
		(jobs: readonly JsonValue[]) =>
		async (path: string): Promise<JsonValue> => {
			if (path.includes("/actions/runners"))
				return { message: "Resource not accessible by integration" };
			if (path.includes("/actions/variables/")) return { message: "Not Found" };
			if (path.includes("/jobs")) return { jobs: [...jobs] };
			return {
				workflow_runs: [
					{
						id: 40,
						path: ".github/workflows/hobo-ci.yml",
						status: "in_progress",
						created_at: new Date(NOW - 400_000).toISOString(),
						updated_at: new Date(NOW - 10_000).toISOString(),
					},
				],
			};
		};
	const divert = (
		jobs: readonly JsonValue[],
		runId: string,
		selected = candidates,
		observer: PrepaidObserver = ledger,
	) =>
		quietly(() =>
			divertSaturatedPrBatch({
				read: read(jobs),
				repository: "o/r",
				ownRunId: 41,
				labels: {
					fleet: "hobo",
					trunk: "hobo-trunk",
					local: "hobo-local-host",
					github: "ubuntu-24.04",
					box: "hobo-box",
				},
				fleetLabel: "hobo",
				localEnrolled: false,
				trunkLend: false,
				limits: { maxWaitSeconds: 120, maxQueued: Number.MAX_SAFE_INTEGER },
				now: () => NOW,
				sleep: async () => {},
				candidates: selected,
				observePrepaid: observer,
				authorizePrepaid: async () => true,
				publicRepository: true,
				runId,
			}),
		);
	const runIds = Array.from({ length: 200 }, (_, index) => `4735683${index}`);

	it("scores the enabled integrations instead of always diverting to the backlogged hobo pool", async () => {
		const runners = new Map<string, number>();
		for (const runId of runIds) {
			const { value } = await divert(live(), runId);
			const runner = value?.runner ?? "ubuntu-24.04";
			runners.set(runner, (runners.get(runner) ?? 0) + 1);
		}
		const toIntegrations = [...runners]
			.filter(([runner]) => runner !== "hobo" && runner !== "ubuntu-24.04")
			.reduce((sum, [, count]) => sum + count, 0);
		assert.ok(toIntegrations > 0, JSON.stringify([...runners]));
		assert.ok((runners.get("hobo") ?? 0) < runIds.length);
		assert.equal(runners.get("jog"), undefined);
	});

	it("prefers an integration with proven open slots over hobo's backlog on every run", async () => {
		const depotPickups = [0, 1, 2].map((index) =>
			job(500 + index, "depot-ubuntu-24.04", "completed", 600 + index, 595),
		);
		for (const runId of runIds.slice(0, 40)) {
			const { value } = await divert(live(depotPickups), runId);
			assert.notEqual(value?.runner, "hobo", runId);
		}
	});

	it("samples an admitted non-metered integration without a pickup, but never a metered one", async () => {
		const boat = candidates.find(
			(candidate) => candidate.id === "integration:boat",
		);
		const depot = candidates.find(
			(candidate) => candidate.id === "integration:depot",
		);
		assert.ok(boat);
		assert.ok(depot);
		const observed: PrepaidObserver = async () => ({
			minutesRemaining: 1000,
			observedAtMs: NOW,
		});
		const seen = new Set<string>();
		for (const runId of runIds) {
			seen.add(
				(await divert(live(), runId, [boat], observed)).value?.runner ?? "",
			);
			assert.notEqual(
				(await divert(live(), runId, [depot], observed)).value?.runner,
				depot.label,
			);
			assert.notEqual(
				(
					await divert(live(), runId, [boat], async () => ({
						minutesRemaining: 0,
						observedAtMs: NOW,
					}))
				).value?.runner,
				boat.label,
			);
		}
		assert.ok(
			seen.has(boat.label),
			"the non-metered sample never received a job",
		);
		assert.ok(seen.has("hobo"), "the non-metered sample was not bounded");
	});

	it("still diverts to hobo when it has an idle slot and no integration is proven", async () => {
		const quietHobo = live().filter(
			(entry) => !(entry as { id: number }).id.toString().startsWith("4"),
		);
		const runners = new Set<string>();
		for (const runId of runIds.slice(0, 40))
			runners.add((await divert(quietHobo, runId)).value?.runner ?? "");
		assert.ok(runners.has("hobo"), [...runners].join(","));
	});
});

async function quietly<T>(
	work: () => Promise<T>,
): Promise<{ value: T; lines: string[] }> {
	const lines: string[] = [];
	const log = console.log;
	console.log = (...parts: unknown[]) => {
		lines.push(parts.map(String).join(" "));
	};
	try {
		return { value: await work(), lines };
	} finally {
		console.log = log;
	}
}
