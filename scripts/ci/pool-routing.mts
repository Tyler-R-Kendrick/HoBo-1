export type PoolHealthState = "healthy" | "degraded" | "unproven" | "down";

const HEALTH_RANK = {
	down: 0,
	unproven: 1,
	degraded: 2,
	healthy: 3,
} as const satisfies Record<PoolHealthState, number>;

export function meetsHealthTier(
	measured: PoolHealthState,
	minimum: PoolHealthState | undefined,
): boolean {
	return minimum === undefined || HEALTH_RANK[measured] >= HEALTH_RANK[minimum];
}

export type PoolObservation<Tier extends string = string> = Readonly<{
	id: string;
	label: string;
	tier: Tier;
	health: PoolHealthState;
	freeSlots: number;
	reason: string;
	idleOnPage?: number | undefined;
	trafficShare?: number | undefined;
	sample?: number | undefined;
	priceClass?: PriceClass | undefined;
	completion?: CompletionEstimate | undefined;
}>;

export type PriceClass = "free" | "prepaid";

export type CompletionEstimate = Readonly<{
	seconds: number;
	fresh: boolean;
}>;

const PRICE_RANK = { free: 0, prepaid: 1 } as const satisfies Record<
	PriceClass,
	number
>;

export type PoolStanding = "proven" | "probational" | "excluded";

export type EligiblePool<Tier extends string = string> = Readonly<{
	id: string;
	label: string;
	tier: Tier;
	freeSlots: number;
	reason: string;
	standing: Exclude<PoolStanding, "excluded">;
	priceClass: PriceClass;
	completion?: CompletionEstimate | undefined;
}>;

export const HOSTED_FALLBACK_RUNNER = "ubuntu-24.04";

export const BOX_FREE_HOSTED_RUNNER = "ubuntu-26.04";

export type PoolChoice<Tier extends string = string> =
	| Readonly<{
			kind: "pool";
			pool: EligiblePool<Tier>;
			ticket: number;
			totalFreeSlots: number;
			eligible: readonly EligiblePool<Tier>[];
	  }>
	| Readonly<{
			kind: "hosted";
			runner: typeof HOSTED_FALLBACK_RUNNER;
			totalFreeSlots: 0;
			eligible: readonly EligiblePool<Tier>[];
	  }>;

const STANDING_RANK = {
	excluded: 0,
	probational: 1,
	proven: 2,
} as const satisfies Record<PoolStanding, number>;

export function poolStanding(
	observation: Pick<
		PoolObservation,
		"health" | "idleOnPage" | "trafficShare" | "sample"
	>,
): PoolStanding {
	if (observation.health === "down") return "excluded";
	if (observation.health === "healthy") return "proven";
	if (
		observation.health === "unproven" &&
		usableSlots(observation.idleOnPage ?? 0) > 0
	)
		return "proven";
	if (observation.health === "unproven") return "excluded";
	const share = observation.trafficShare ?? 0;
	const sample = observation.sample ?? 1;
	return Number.isFinite(share) &&
		Number.isFinite(sample) &&
		share > 0 &&
		sample >= 0 &&
		sample < share
		? "probational"
		: "excluded";
}

export function usableSlots(freeSlots: number): number {
	return Number.isSafeInteger(freeSlots) && freeSlots > 0 ? freeSlots : 0;
}

const byLabelThenId = (
	left: Readonly<{ label: string; id: string }>,
	right: Readonly<{ label: string; id: string }>,
) =>
	left.label < right.label
		? -1
		: left.label > right.label
			? 1
			: left.id < right.id
				? -1
				: left.id > right.id
					? 1
					: 0;

type MergedPool<Tier extends string> = {
	first: PoolObservation<Tier>;
	standing: PoolStanding;
	slots: number;
	priceClass: PriceClass;
	completion: CompletionEstimate | undefined;
};

function usableCompletion(
	completion: CompletionEstimate | undefined,
): CompletionEstimate | undefined {
	return completion !== undefined &&
		Number.isFinite(completion.seconds) &&
		completion.seconds >= 0
		? completion
		: undefined;
}

function mergeCompletion(
	left: CompletionEstimate | undefined,
	right: CompletionEstimate | undefined,
): CompletionEstimate | undefined {
	if (left === undefined || right === undefined) return undefined;
	return {
		seconds: Math.max(left.seconds, right.seconds),
		fresh: left.fresh && right.fresh,
	};
}

export function eligiblePools<Tier extends string>(
	observations: readonly PoolObservation<Tier>[],
): EligiblePool<Tier>[] {
	const merged = new Map<string, MergedPool<Tier>>();
	for (const observation of [...observations].sort(byLabelThenId)) {
		const standing = poolStanding(observation);
		const slots = usableSlots(observation.freeSlots);
		const priceClass = observation.priceClass ?? "free";
		const completion = usableCompletion(observation.completion);
		const seen = merged.get(observation.label);
		merged.set(
			observation.label,
			seen === undefined
				? { first: observation, standing, slots, priceClass, completion }
				: {
						first: seen.first,
						standing:
							STANDING_RANK[standing] < STANDING_RANK[seen.standing]
								? standing
								: seen.standing,
						slots: Math.min(seen.slots, slots),
						priceClass:
							PRICE_RANK[priceClass] > PRICE_RANK[seen.priceClass]
								? priceClass
								: seen.priceClass,
						completion: mergeCompletion(seen.completion, completion),
					},
		);
	}
	const usable = [...merged.values()].filter(
		(pool) => pool.standing !== "excluded" && pool.slots > 0,
	);
	if (usable.length === 0) return [];
	const cheapest = Math.min(
		...usable.map((pool) => PRICE_RANK[pool.priceClass]),
	);
	const inClass = usable.filter(
		(pool) => PRICE_RANK[pool.priceClass] === cheapest,
	);
	const proven = inClass.filter((pool) => pool.standing === "proven");
	const tier = proven.length > 0 ? proven : inClass;
	const fresh = tier.filter((pool) => pool.completion?.fresh === true);
	const fastest =
		fresh.length === 0
			? tier
			: fresh.filter(
					(pool) =>
						(pool.completion?.seconds ?? Number.POSITIVE_INFINITY) <=
						Math.min(
							...fresh.map(
								(other) =>
									other.completion?.seconds ?? Number.POSITIVE_INFINITY,
							),
						),
				);
	return fastest
		.map((pool): EligiblePool<Tier> => {
			const standing = pool.standing === "proven" ? "proven" : "probational";
			const base = {
				id: pool.first.id,
				label: pool.first.label,
				tier: pool.first.tier,
				freeSlots: pool.slots,
				reason: pool.first.reason,
				standing,
				priceClass: pool.priceClass,
			} as const;
			return pool.completion === undefined
				? base
				: { ...base, completion: pool.completion };
		})
		.sort(byLabelThenId);
}

export function ticketFor(draw: number, total: number): number {
	if (!Number.isFinite(draw) || draw < 0 || draw >= 1)
		throw new RangeError(`a routing draw must be in [0, 1), not ${draw}`);
	if (!Number.isSafeInteger(total) || total < 1)
		throw new RangeError(`a ticket needs a positive total, not ${total}`);
	return Math.min(Math.floor(draw * total), total - 1);
}

export function ticketOwner<Tier extends string>(
	eligible: readonly EligiblePool<Tier>[],
	ticket: number,
): EligiblePool<Tier> {
	let seen = 0;
	for (const pool of eligible) {
		seen += pool.freeSlots;
		if (ticket < seen) return pool;
	}
	throw new RangeError(`ticket ${ticket} is past ${seen} free slot(s)`);
}

export function choosePool<Tier extends string>(
	observations: readonly PoolObservation<Tier>[],
	draw: number,
): PoolChoice<Tier> {
	const eligible = eligiblePools(observations);
	const totalFreeSlots = eligible.reduce(
		(sum, pool) => sum + pool.freeSlots,
		0,
	);
	if (totalFreeSlots === 0)
		return {
			kind: "hosted",
			runner: HOSTED_FALLBACK_RUNNER,
			totalFreeSlots: 0,
			eligible,
		};
	const ticket = ticketFor(draw, totalFreeSlots);
	return {
		kind: "pool",
		pool: ticketOwner(eligible, ticket),
		ticket,
		totalFreeSlots,
		eligible,
	};
}

export function drawFor(runId: string, salt = "equal-capacity"): number {
	let hash = 0x811c9dc5;
	for (const char of `${runId}:${salt}`) {
		hash ^= char.codePointAt(0) ?? 0;
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash / 0x1_0000_0000;
}

export type QueuedJob = Readonly<{
	id?: number | string;
	name: string;
	labels: readonly string[];
	createdAtMs: number;
	event?: string;
}>;

export type JobMatcher = Readonly<{
	labelsAny: readonly string[];
	excludeLabels?: readonly string[];
	singleLabelOnly: boolean;
	excludeNames: readonly string[];
	minAgeSeconds: number;
}>;

const SETUP_HEAVY_NAMES = [
	"emulator",
	"docker",
	"OCI image",
	"container",
	"Live data engines",
	"Testcontainers",
	"image",
	"deps layer",
	"Strict v2 store",
] as const;

const HOSTED_ONLY_NAMES = ["git tag", "npm publish"] as const;

export const JOB_MATCHERS = {
	local: {
		labelsAny: ["ubuntu-24.04", "boat"],
		singleLabelOnly: true,
		excludeNames: [...SETUP_HEAVY_NAMES, ...HOSTED_ONLY_NAMES],
		minAgeSeconds: 45,
	},
	boat: {
		labelsAny: ["ubuntu-24.04", "hobo", "hobo-trunk"],
		singleLabelOnly: false,
		excludeNames: [],
		minAgeSeconds: 45,
	},
	"agent37-trunk": {
		labelsAny: ["hobo-trunk", "hobo-agent37", "agent37"],
		singleLabelOnly: false,
		excludeNames: [],
		minAgeSeconds: 120,
	},
	"agent37-hobo": {
		labelsAny: ["hobo"],
		excludeLabels: ["hobo-trunk", "hobo-agent37", "agent37"],
		singleLabelOnly: false,
		excludeNames: [],
		minAgeSeconds: 120,
	},
} as const satisfies Record<string, JobMatcher>;

export const LOCAL_POOL_LABELS: readonly string[] =
	JOB_MATCHERS.local.labelsAny;

export function dockerRunner(runner: string): string {
	return LOCAL_POOL_LABELS.includes(runner) ? BOX_FREE_HOSTED_RUNNER : runner;
}

export function jobEligible(
	job: QueuedJob,
	matcher: JobMatcher,
	nowMs: number,
): boolean {
	if (!job.labels.some((label) => matcher.labelsAny.includes(label)))
		return false;
	if (job.labels.some((label) => matcher.excludeLabels?.includes(label)))
		return false;
	if (matcher.singleLabelOnly && job.labels.length !== 1) return false;
	const name = job.name.toLowerCase();
	if (
		matcher.excludeNames.some((fragment) =>
			name.includes(fragment.toLowerCase()),
		)
	)
		return false;
	return nowMs - job.createdAtMs >= matcher.minAgeSeconds * 1000;
}

export function eligibleJobs(
	jobs: readonly QueuedJob[],
	matcher: JobMatcher,
	nowMs: number,
): readonly QueuedJob[] {
	return jobs
		.filter((job) => jobEligible(job, matcher, nowMs))
		.slice()
		.sort((a, b) => {
			const rank = (job: QueuedJob) => (job.event === "merge_group" ? 0 : 1);
			return rank(a) - rank(b) || a.createdAtMs - b.createdAtMs;
		});
}

export function pickJob(
	jobs: readonly QueuedJob[],
	matcher: JobMatcher,
	nowMs: number,
): QueuedJob | undefined {
	return eligibleJobs(jobs, matcher, nowMs)[0];
}

export const STARVE_TICKS = 2;

export function starvedWithCapacity(input: {
	freeSlots: number;
	eligibleJobs: number;
	ticksWithoutLaunch: number;
}): boolean {
	return (
		usableSlots(input.freeSlots) > 0 &&
		input.eligibleJobs > 0 &&
		input.ticksWithoutLaunch >= STARVE_TICKS
	);
}

export const FAILED_AT_START_LIMIT = 2;
export const UNPROVEN_POOL_TRAFFIC_SHARE = 0.25;
export const HEALTHY_POOL_PICKUP_RATIO = 0.9;

export type LedgerState = "minutes" | "empty" | "stale";

export type HealthEvidence = Readonly<{
	timelyPickups: number;
	slowPickups: number;
	abandoned: number;
	abandonedSinceLastPickup: boolean;
	stuckWaiting: number;
	refusedSinceLastSustained: number;
	queueReadable: boolean;
	ledger?: LedgerState | undefined;
}>;

export type HealthVerdict = Readonly<{
	state: PoolHealthState;
	trafficShare: number;
}>;

export function classifyPoolHealth(evidence: HealthEvidence): HealthVerdict {
	const down = { state: "down", trafficShare: 0 } as const;
	if (!evidence.queueReadable) return down;
	if (evidence.ledger === "stale") return down;
	const {
		timelyPickups,
		slowPickups,
		abandoned,
		abandonedSinceLastPickup,
		stuckWaiting,
		refusedSinceLastSustained,
	} = evidence;
	if (refusedSinceLastSustained >= FAILED_AT_START_LIMIT) return down;
	if (stuckWaiting > 0 || abandonedSinceLastPickup) return down;
	const outcomes = timelyPickups + slowPickups + abandoned;
	if (outcomes === 0)
		return { state: "unproven", trafficShare: UNPROVEN_POOL_TRAFFIC_SHARE };
	const ratio = timelyPickups / outcomes;
	if (ratio >= HEALTHY_POOL_PICKUP_RATIO)
		return { state: "healthy", trafficShare: 1 };
	if (ratio === 0) return down;
	return { state: "degraded", trafficShare: ratio };
}

export function meteredSlots(input: {
	ledger: LedgerState;
	maxConcurrency: number;
	running: number;
}): number {
	return input.ledger === "minutes"
		? usableSlots(input.maxConcurrency - Math.max(0, input.running))
		: 0;
}

export const ESTIMATE_MAX_AGE_MS = 60 * 60 * 1000;

export type CompletionInputs = Readonly<{
	queueDepth: number;
	freeSlots: number;
	idleRunners: number;
	pickupLatencySeconds: number;
	coldStartSeconds: number;
	runSeconds: number | undefined;
	machineFactor?: number | undefined;
	observedAtMs: number;
}>;

export function estimateCompletion(
	input: CompletionInputs,
	nowMs: number,
): CompletionEstimate | undefined {
	const factor = input.machineFactor ?? 1;
	const numbers = [
		input.queueDepth,
		input.pickupLatencySeconds,
		input.coldStartSeconds,
		input.runSeconds ?? Number.NaN,
		factor,
	];
	if (numbers.some((value) => !Number.isFinite(value) || value < 0))
		return undefined;
	const run = (input.runSeconds ?? 0) * factor;
	const rounds = Math.floor(input.queueDepth / Math.max(1, input.freeSlots));
	const start =
		input.pickupLatencySeconds +
		(input.idleRunners > 0 ? 0 : input.coldStartSeconds) +
		rounds * run;
	return {
		seconds: start + run,
		fresh:
			input.observedAtMs <= nowMs &&
			nowMs - input.observedAtMs <= ESTIMATE_MAX_AGE_MS,
	};
}
