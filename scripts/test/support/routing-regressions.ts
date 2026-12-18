import fc from "fast-check";
import type {
	HealthEvidence,
	PoolHealthState,
	PoolObservation,
} from "../../ci/pool-routing.mts";
import {
	type ExternalCandidate,
	type JsonValue,
	type SeenJob,
	selfHostedLadder,
} from "../../ci/route-runner.mts";

export const SEED = 2303;
export const RUNS = 200;
export const NOW = Date.parse("2026-12-03T16:00:00Z");
export const LIMITS = { maxWaitSeconds: 120, maxQueued: 4 };
export const LABEL = "hobo-trunk";
export const HEALTHS: readonly PoolHealthState[] = [
	"healthy",
	"degraded",
	"unproven",
	"down",
];

export const loadArb = fc.record({
	queued: fc.integer({ min: 0, max: 40 }),
	oldestWaitSeconds: fc.integer({ min: 0, max: 7200 }),
	recentPickups: fc.integer({ min: 0, max: 20 }),
	slowestRecentPickupSeconds: fc.integer({ min: 0, max: 7200 }),
});

export const jobArb: fc.Arbitrary<SeenJob> = fc
	.record({
		createdAgo: fc.integer({ min: 0, max: 2 * 24 * 3600 }),
		startedAfter: fc.option(fc.integer({ min: 0, max: 3600 }), {
			nil: undefined,
		}),
		finished: fc.boolean(),
		failedAtStart: fc.boolean(),
	})
	.map(({ createdAgo, startedAfter, finished, failedAtStart }) => {
		const createdAtMs = NOW - createdAgo * 1000;
		const startedAtMs =
			startedAfter === undefined
				? undefined
				: Math.min(NOW, createdAtMs + startedAfter * 1000);
		const queued: SeenJob = { runId: 1, labels: [LABEL], createdAtMs };
		if (startedAtMs === undefined) return queued;
		const started: SeenJob = { ...queued, startedAtMs };
		const ended: SeenJob = finished ? { ...started, finished: true } : started;
		return failedAtStart ? { ...ended, failedAtStartMs: startedAtMs } : ended;
	});

export const runnerPage = (
	...entries: readonly { label: string; idle: number }[]
): JsonValue => {
	const runners: JsonValue[] = [];
	for (const entry of entries)
		for (let index = 0; index < entry.idle; index += 1)
			runners.push({
				id: runners.length + 1,
				status: "online",
				busy: false,
				labels: [{ name: entry.label }],
			});
	return { total_count: runners.length, runners };
};

export const timelyJobs = (
	labels: readonly string[],
	runId = 21,
): JsonValue[] =>
	labels.flatMap((label, at) =>
		[0, 1].map((index) => ({
			id: runId * 100 + at * 2 + index,
			run_id: runId,
			labels: [label],
			runner_name: `${label}-runner`,
			created_at: new Date(NOW - 180_000).toISOString(),
			started_at: new Date(NOW - 175_000).toISOString(),
			completed_at: new Date(NOW - 60_000).toISOString(),
			status: "completed",
			conclusion: "success",
		})),
	);

export const readQueue = (page: JsonValue, jobs: readonly JsonValue[]) => {
	const runIds = [
		...new Set(jobs.map((job) => (job as { run_id: number }).run_id)),
	];
	const runs = runIds.map((id) => ({
		id,
		status: "completed",
		conclusion: "success",
		created_at: new Date(NOW - 180_000).toISOString(),
		updated_at: new Date(NOW - 60_000).toISOString(),
	}));
	return async (path: string): Promise<JsonValue> => {
		if (path.includes("/runners")) return page;
		const match = path.match(/\/runs\/(\d+)\/jobs/u);
		if (match)
			return {
				jobs: jobs.filter(
					(job) => (job as { run_id: number }).run_id === Number(match[1]),
				),
			};
		return { workflow_runs: runs };
	};
};

export const external = (
	label: string,
	tier: ExternalCandidate["tier"] = "external",
): ExternalCandidate => ({
	id: `ci:${label}`,
	provider: "arc",
	label,
	tier,
	basis: "prepaid-host",
	publicRepositories: true,
});

export const coldFleet = (
	runId: string,
	idle: Readonly<Record<string, number>>,
) =>
	selfHostedLadder({
		authorizePrepaid: async () => true,
		read: readQueue(
			runnerPage(
				...Object.entries(idle).map(([label, count]) => ({
					label,
					idle: count,
				})),
			),
			[],
		),
		repository: "o/r",
		ownRunId: 99,
		now: () => NOW,
		fleetLabel: LABEL,
		localLabel: "hobo-local-host",
		peerPools: [
			{ label: "hobo", tier: "fleet" },
			{ label: "hobo-agent37", tier: "agent37" },
		],
		candidates: [external("hobo-agent37", "agent37"), external("boat", "boat")],
		limits: LIMITS,
		publicRepository: true,
		runId,
		admitOnDemand: true,
	});
export const BLACKSMITH: ExternalCandidate = {
	id: "integration:blacksmith",
	provider: "blacksmith",
	label: "blacksmith-2vcpu-ubuntu-2404",
	tier: "external",
	basis: "metered",
	publicRepositories: true,
	concurrency: 4,
	includedMinutesPerMonth: 3000,
};
export const evidenceArb: fc.Arbitrary<HealthEvidence> = fc.record({
	timelyPickups: fc.integer({ min: 0, max: 6 }),
	slowPickups: fc.integer({ min: 0, max: 6 }),
	abandoned: fc.integer({ min: 0, max: 3 }),
	abandonedSinceLastPickup: fc.boolean(),
	stuckWaiting: fc.integer({ min: 0, max: 3 }),
	refusedSinceLastSustained: fc.integer({ min: 0, max: 3 }),
	queueReadable: fc.boolean(),
	ledger: fc.constantFrom("minutes", "empty", "stale", undefined),
});
export const pool = (
	label: string,
	seconds: number,
	freeSlots: number,
	priceClass: "free" | "prepaid" = "free",
): PoolObservation<string> => ({
	id: label,
	label,
	tier: "fleet",
	health: "healthy",
	freeSlots,
	reason: label,
	priceClass,
	completion: { seconds, fresh: true },
});
