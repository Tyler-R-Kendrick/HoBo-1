import assert from "node:assert/strict";
import { describe, it } from "node:test";
import fc from "fast-check";
import {
	eligibleJobs,
	JOB_MATCHERS,
	type JobMatcher,
	jobEligible,
	pickJob,
	type QueuedJob,
	STARVE_TICKS,
	starvedWithCapacity,
} from "../ci/pool-routing.mts";

const SEED = 2303;
const RUNS = 400;
const NOW = Date.parse("2026-12-03T16:00:00Z");
const LABELS = [
	"ubuntu-24.04",
	"boat",
	"hobo",
	"hobo-trunk",
	"hobo-agent37",
	"agent37",
	"windows-latest",
	"gpu",
] as const;
const NAMES = [
	"unit tests",
	"lint",
	"Docker build",
	"emulator suite",
	"OCI image publish",
	"Testcontainers run",
	"live data engines",
	'quote " and | pipe',
	"(a|b)",
] as const;

const jobArb: fc.Arbitrary<QueuedJob> = fc
	.record({
		id: fc.integer({ min: 1, max: 1_000_000 }),
		name: fc.constantFrom(...NAMES),
		labels: fc.uniqueArray(fc.constantFrom(...LABELS), {
			minLength: 1,
			maxLength: 3,
		}),
		age: fc.integer({ min: 0, max: 3600 }),
		event: fc.constantFrom("pull_request", "merge_group", "push"),
	})
	.map(({ id, name, labels, age, event }) => ({
		id,
		name,
		labels,
		createdAtMs: NOW - age * 1000,
		event,
	}));

const queueArb = fc.array(jobArb, { maxLength: 30 });
const matcherArb = fc.constantFrom(
	...(Object.values(JOB_MATCHERS) as JobMatcher[]),
);

function specEligible(job: QueuedJob, matcher: JobMatcher): boolean {
	const wanted = matcher.labelsAny.some((label) => job.labels.includes(label));
	const barred = (matcher.excludeLabels ?? []).some((label) =>
		job.labels.includes(label),
	);
	const single = !matcher.singleLabelOnly || job.labels.length === 1;
	const heavy = matcher.excludeNames.some((fragment) =>
		job.name.toLowerCase().includes(fragment.toLowerCase()),
	);
	const old = (NOW - job.createdAtMs) / 1000 >= matcher.minAgeSeconds;
	return wanted && !barred && single && !heavy && old;
}

type PoolName = "agent37" | "boat" | "box" | "hobo-trunk";
const POOLS: readonly PoolName[] = ["agent37", "boat", "box", "hobo-trunk"];
type Obs = "healthy" | "unproven-idle" | "sampled-in" | "sampled-out" | "down";
type Sim = {
	obs: Record<PoolName, Obs>;
	free: Record<PoolName, number>;
	running: Record<PoolName, number>;
	qd: number;
	idle: Record<PoolName, number>;
};
type Action =
	| { kind: "observe"; pool: PoolName; obs: Obs }
	| { kind: "change"; pool: PoolName; free: number }
	| { kind: "finish"; pool: PoolName }
	| { kind: "enqueue" }
	| { kind: "cycle"; pool: PoolName };

const actionArb: fc.Arbitrary<Action> = fc.oneof(
	fc.record({
		kind: fc.constant("observe" as const),
		pool: fc.constantFrom(...POOLS),
		obs: fc.constantFrom<Obs>(
			"healthy",
			"unproven-idle",
			"sampled-in",
			"sampled-out",
			"down",
		),
	}),
	fc.record({
		kind: fc.constant("change" as const),
		pool: fc.constantFrom(...POOLS),
		free: fc.integer({ min: 0, max: 1 }),
	}),
	fc.record({
		kind: fc.constant("finish" as const),
		pool: fc.constantFrom(...POOLS),
	}),
	fc.record({ kind: fc.constant("enqueue" as const) }),
	fc.record({
		kind: fc.constant("cycle" as const),
		pool: fc.constantFrom(...POOLS),
	}),
);

function waiting(state: Sim, pool: PoolName): boolean {
	return state.obs[pool] === "healthy" && state.free[pool] > 0 && state.qd > 0;
}

function step(state: Sim, action: Action): Sim {
	const next: Sim = {
		obs: { ...state.obs },
		free: { ...state.free },
		running: { ...state.running },
		qd: state.qd,
		idle: { ...state.idle },
	};
	if (action.kind === "observe") next.obs[action.pool] = action.obs;
	else if (action.kind === "change") {
		if (action.free <= 1 - state.running[action.pool])
			next.free[action.pool] = action.free;
	} else if (action.kind === "finish") {
		if (state.running[action.pool] > 0) {
			next.running[action.pool] -= 1;
			next.free[action.pool] += 1;
		}
	} else if (action.kind === "enqueue") {
		if (state.qd === 0) next.qd = 1;
	} else {
		const queue: QueuedJob[] = Array.from({ length: state.qd }, (_, id) => ({
			id,
			name: "unit tests",
			labels: ["ubuntu-24.04"],
			createdAtMs: NOW - 600_000,
		}));
		if (
			waiting(state, action.pool) &&
			pickJob(queue, JOB_MATCHERS.local, NOW) !== undefined
		) {
			next.running[action.pool] += 1;
			next.free[action.pool] -= 1;
			next.qd = 0;
			next.idle[action.pool] = 0;
		} else
			next.idle[action.pool] = waiting(state, action.pool)
				? Math.min(state.idle[action.pool] + 1, STARVE_TICKS + 1)
				: 0;
	}
	return next;
}

describe("job matcher conformance with PoolRouting.tla", () => {
	it("picks a job whenever the specification finds an eligible one, and never an ineligible one", () => {
		fc.assert(
			fc.property(queueArb, matcherArb, (queue, matcher) => {
				const expected = queue.filter((job) => specEligible(job, matcher));
				const picked = pickJob(queue, matcher, NOW);
				assert.equal(picked !== undefined, expected.length > 0);
				assert.equal(eligibleJobs(queue, matcher, NOW).length, expected.length);
				if (picked !== undefined) assert.ok(specEligible(picked, matcher));
				for (const job of queue)
					assert.equal(
						jobEligible(job, matcher, NOW),
						specEligible(job, matcher),
					);
			}),
			{ seed: SEED, numRuns: RUNS },
		);
	});

	it("serves merge groups first and the oldest job within a class", () => {
		fc.assert(
			fc.property(queueArb, (queue) => {
				const matcher = JOB_MATCHERS.boat;
				const picked = pickJob(queue, matcher, NOW);
				const pool = queue.filter((job) => specEligible(job, matcher));
				if (picked === undefined) return;
				const rank = (job: QueuedJob) => (job.event === "merge_group" ? 0 : 1);
				for (const job of pool) {
					assert.ok(rank(picked) <= rank(job));
					if (rank(picked) === rank(job))
						assert.ok(picked.createdAtMs <= job.createdAtMs);
				}
			}),
			{ seed: SEED + 1, numRuns: RUNS },
		);
	});

	it("local pool takes single-label ubuntu-24.04 jobs after 45 seconds, never multi-label or setup-heavy ones", () => {
		fc.assert(
			fc.property(jobArb, (job) => {
				const eligible = jobEligible(job, JOB_MATCHERS.local, NOW);
				const single = job.labels.length === 1;
				const wanted = job.labels.some(
					(l) => l === "ubuntu-24.04" || l === "boat",
				);
				const heavy =
					/emulator|docker|oci image|container|live data engines|testcontainers|image|deps layer|strict v2 store|git tag|npm publish/iu.test(
						job.name,
					);
				const old = NOW - job.createdAtMs >= 45_000;
				assert.equal(eligible, single && wanted && !heavy && old);
			}),
			{ seed: SEED + 2, numRuns: RUNS },
		);
	});

	it("WorkConservation: along any run of the model's actions, a healthy pool with a free slot never idles past two cycles beside eligible work", () => {
		fc.assert(
			fc.property(fc.array(actionArb, { maxLength: 60 }), (actions) => {
				let state: Sim = {
					obs: {
						agent37: "healthy",
						boat: "healthy",
						box: "healthy",
						"hobo-trunk": "healthy",
					},
					free: { agent37: 0, boat: 0, box: 0, "hobo-trunk": 0 },
					running: { agent37: 0, boat: 0, box: 0, "hobo-trunk": 0 },
					qd: 0,
					idle: { agent37: 0, boat: 0, box: 0, "hobo-trunk": 0 },
				};
				for (const action of actions) {
					state = step(state, action);
					for (const pool of POOLS) {
						assert.ok(state.idle[pool] <= STARVE_TICKS);
						assert.ok(state.free[pool] >= 0);
						assert.ok(state.free[pool] + state.running[pool] <= 1);
					}
				}
			}),
			{ seed: SEED + 3, numRuns: RUNS },
		);
	});

	it("starvation fires exactly when capacity, eligible work and two idle ticks coincide", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: -2, max: 4 }),
				fc.integer({ min: 0, max: 5 }),
				fc.integer({ min: 0, max: 5 }),
				(freeSlots, eligible, ticks) => {
					assert.equal(
						starvedWithCapacity({
							freeSlots,
							eligibleJobs: eligible,
							ticksWithoutLaunch: ticks,
						}),
						freeSlots > 0 && eligible > 0 && ticks >= STARVE_TICKS,
					);
				},
			),
			{ seed: SEED + 4, numRuns: RUNS },
		);
	});
});
