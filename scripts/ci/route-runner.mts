#!/usr/bin/env node

import { appendFileSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { authorizeObservedPools } from "../../packages/internal/ci/core/src/pool-authorization.ts";
import {
	choosePool,
	classifyPoolHealth,
	dockerRunner,
	drawFor,
	FAILED_AT_START_LIMIT,
	HEALTHY_POOL_PICKUP_RATIO,
	meetsHealthTier,
	type PoolObservation,
	poolStanding,
	UNPROVEN_POOL_TRAFFIC_SHARE,
} from "./pool-routing.mts";

export {
	FAILED_AT_START_LIMIT,
	HEALTHY_POOL_PICKUP_RATIO,
	UNPROVEN_POOL_TRAFFIC_SHARE,
};

import {
	asNumber,
	asObject,
	asText,
	type JsonObject,
	type JsonValue,
	judgeRoutingSlip,
	type MergeGroupPoolHealth,
	type ParsedRoutingSlip,
	parseJson,
	type RoutingSlipClassName,
	type RoutingSlipRefusal,
	RUNNER_ROUTING_PATH,
	type RunnerRouting,
	type RunnerRoutingPool,
	readRoutingSlip,
	readRunnerRouting,
	routingLabels,
} from "./runner-routing.mts";

// public-contract: GitHub's machine type the route job falls back to.
export const DEFAULT_GITHUB_MACHINE_TYPE = "ubuntu-24.04";
// public-contract: the runs-on label a registered local box serves.
export const LOCAL_HOST_RUNNER_LABEL = "hobo-local-host";

export type Agent37PoolObservation = Readonly<{
	activeRunners: number;
}>;

export type Agent37Capacity = Readonly<{
	runsOn: string;
	runnerNamePrefix: string;
	freeRunners: number;
}>;

export function agent37Capacity(
	pool: RunnerRoutingPool,
	observation: Agent37PoolObservation,
): Agent37Capacity | undefined {
	const runsOn = pool.labels[0] ?? "";
	if (
		!Number.isSafeInteger(pool.maxRunners) ||
		pool.maxRunners < 1 ||
		pool.maxRunners > 10_000 ||
		pool.labels.length < 1 ||
		pool.labels.length > 16 ||
		pool.labels.some((label) => label.trim().length === 0) ||
		runsOn.length === 0 ||
		pool.runnerNamePrefix.length < 1 ||
		pool.runnerNamePrefix.length > 128 ||
		!Number.isSafeInteger(observation.activeRunners) ||
		observation.activeRunners < 0
	)
		return undefined;
	const freeRunners = pool.maxRunners - observation.activeRunners;
	if (freeRunners < 1) return undefined;
	return { runsOn, runnerNamePrefix: pool.runnerNamePrefix, freeRunners };
}

/** `auto` falls back; the others pin one tier, `fleet` being the behaviour before routing. */
export const ROUTE_MODES = ["auto", "fleet", "local", "github"] as const;
export type RouteMode = (typeof ROUTE_MODES)[number];

/**
 * How long a run that has started may go without choosing a runner before it
 * is taken to have chosen. The route job is the first thing a run does and
 * takes seconds; a run older than this that still shows no finished job is
 * stuck somewhere else.
 */
export const BURST_SECONDS = 60;
/** The workflow whose only work is to be picked up by each self-hosted label. */
export const PROBE_WORKFLOW_PATH = ".github/workflows/fleet-probe.yml";
export const ROUTED_WORKFLOW_PATHS: ReadonlySet<string> = new Set([
	".github/workflows/hobo-ci.yml",
	".github/workflows/release-ts-autocode.yml",
	".github/workflows/relay-deploy.yml",
	".github/workflows/release-hobo.yml",
	".github/workflows/pricing-ci.yml",
]);
/** Probe runs read per decision: the newest may still be waiting, the ones before it say how the last went. */
export const MAX_PROBE_LOOKUPS = 3;

/**
 * How long a run waits for a probe that is under way before it gives up on a
 * backend no runner has been seen on. Only a run with nothing else to go on
 * waits: after a quiet spell the fleet is still used if it answers.
 */
export const PROBE_WAIT_SECONDS = 60;
export const PROBE_POLL_SECONDS = 10;

export type RouteTier =
	| "fleet"
	| "local"
	| "github"
	| "agent37"
	| "boat"
	| "external";

/** A job has waited this long for a label: that backend is not taking jobs. */
export const DEFAULT_MAX_WAIT_SECONDS = 120;
/**
 * This many jobs already waiting for a label: a new run's jobs would queue
 * behind them. The fleet's box has two slots, so four waiting is two rounds.
 */
export const DEFAULT_MAX_QUEUED = 32;
/** How far back a started job still says how quickly the backend picks jobs up. */
export const RECENT_PICKUP_SECONDS = 15 * 60;
/** A job queued this long was abandoned, not kept waiting; it says nothing about now. */
export const STALE_WAIT_SECONDS = 24 * 60 * 60;
/** Job lists read per decision, split between the oldest and the newest unfinished runs. */
export const MAX_RUN_LOOKUPS = 8;
/**
 * How long a slow pickup counts against a backend. Longer than the window a
 * pickup counts for it: the probe is one small job, and a runner taking it at
 * once says the label is alive, not that it can take a run. A run sent to the
 * fleet on that alone waited 17 minutes for runners. A real job that waited
 * past the limit keeps the backend out for this long, so a fleet that cannot
 * keep up is tried once in the hour, not by every run that finds it idle.
 */
export const SLOW_PICKUP_MEMORY_SECONDS = 60 * 60;
/**
 * Finished runs read per decision, the longest-running first. A slow backend
 * shows in the runs it slowed down, and once those finish they are no longer
 * among the unfinished runs this reads.
 */
export const MAX_FINISHED_LOOKUPS = 3;
export const FAILED_AT_START_SECONDS = 60;

/** A job seen in the queue; `startedAtMs` is set once a runner has taken it. */
export type SeenJob = Readonly<{
	runId: number;
	labels: readonly string[];
	createdAtMs: number;
	startedAtMs?: number;
	finished?: true;
	abandonedAtMs?: number;
	failedAtStartMs?: number;
	runnerGroup?: string;
}>;

export type RouteLimits = Readonly<{
	maxWaitSeconds: number;
	maxQueued: number;
}>;

/** What the queue shows for one label. */
export type LabelLoad = Readonly<{
	queued: number;
	oldestWaitSeconds: number;
	/** Jobs a runner took within the recent window. */
	recentPickups: number;
	slowestRecentPickupSeconds: number;
}>;

/** What took the fleet out of a decision: the relay's slip, the queue, or nothing. */
export type RefusedBy = "slip" | "queue" | "none";

/**
 * What became of the routing slip for this decision. `used`: it was consulted,
 * for the relay's `reason`; the queue may still refuse a fleet it named.
 * `fallback`: none could be used, for `why`, and the
 * queue decided. `unasked`: a pin or batch admission decides
 * the tier without reading a slip.
 */
export type SlipAnswer =
	| Readonly<{ kind: "used"; reason: string; from: string }>
	| Readonly<{ kind: "fallback"; why: string }>
	| Readonly<{ kind: "unasked"; why: UnaskedWhy }>;

export type MergeGroupHostedProbe = Readonly<{
	idle: boolean;
	summary: string;
	trunkIdle?: boolean | undefined;
	trunkSummary?: string | undefined;
	runnerPageIdleTrunk?: boolean | undefined;
}>;

export type RouteDecision = Readonly<{
	tier: RouteTier;
	runner: string;
	reason: string;
	/** Left out where nothing could have refused the fleet (a pinned tier). */
	refusedBy?: RefusedBy | undefined;
	/** What became of the routing slip; left out by the queue rule alone. */
	slip?: SlipAnswer | undefined;
	mergeGroupHostedProbe?: MergeGroupHostedProbe | undefined;
}>;

const seconds = (fromMs: number, toMs: number) =>
	Math.max(0, Math.floor((toMs - fromMs) / 1000));

/**
 * The load on exactly `label`: jobs still waiting (ignoring abandoned ones)
 * and how long the jobs a runner took recently had to wait.
 */
export function labelLoad(
	jobs: readonly SeenJob[],
	label: string,
	nowMs: number,
	slowPickupWindowSeconds = SLOW_PICKUP_MEMORY_SECONDS,
): LabelLoad {
	const asking = jobs.filter(
		(job) => job.labels.length === 1 && job.labels[0]?.toLowerCase() === label,
	);
	const waits = asking
		.filter(
			(job) => job.startedAtMs === undefined && job.abandonedAtMs === undefined,
		)
		.map((job) => seconds(job.createdAtMs, nowMs))
		.filter((wait) => wait < STALE_WAIT_SECONDS);
	const pickedUpWithin = (window: number) =>
		asking.flatMap((job) =>
			job.startedAtMs !== undefined && seconds(job.startedAtMs, nowMs) <= window
				? [seconds(job.createdAtMs, job.startedAtMs)]
				: [],
		);
	const longest = (values: readonly number[]) =>
		values.reduce((most, value) => Math.max(most, value), 0);
	return {
		queued: waits.length,
		oldestWaitSeconds: longest(waits),
		recentPickups: pickedUpWithin(RECENT_PICKUP_SECONDS).length,
		slowestRecentPickupSeconds: longest(
			pickedUpWithin(slowPickupWindowSeconds),
		),
	};
}

/**
 * A backend is refusing jobs when one has waited for it past the limit, it was
 * slow to pick one up within the slow-pickup memory, or as many jobs as the
 * limit are already waiting. The last is what a wait alone misses: a queue that was just
 * emptied and refilled is full long before its oldest job is old.
 */
export function runningJobs(jobs: readonly SeenJob[], label: string): number {
	return jobs.filter(
		(job) =>
			job.labels.length === 1 &&
			job.labels[0]?.toLowerCase() === label &&
			job.startedAtMs !== undefined &&
			job.finished !== true,
	).length;
}

export type PoolHealthState = "healthy" | "degraded" | "unproven" | "down";

export type PoolHealth = Readonly<{
	state: PoolHealthState;
	trafficShare: number;
	timelyPickups: number;
	slowPickups: number;
	abandoned: number;
	stuckWaiting: number;
	failedAtStart: number;
}>;

export function poolHealth(
	jobs: readonly SeenJob[],
	label: string,
	nowMs: number,
	maxWaitSeconds: number,
	windowSeconds = SLOW_PICKUP_MEMORY_SECONDS,
	queueReadable = true,
): PoolHealth {
	const asking = jobs.filter(
		(job) => job.labels.length === 1 && job.labels[0]?.toLowerCase() === label,
	);
	const stuckWaiting = asking.filter((job) => {
		if (job.startedAtMs !== undefined || job.abandonedAtMs !== undefined)
			return false;
		const wait = seconds(job.createdAtMs, nowMs);
		return wait >= maxWaitSeconds && wait < STALE_WAIT_SECONDS;
	}).length;
	const pickupWaits = asking.flatMap((job) =>
		job.startedAtMs !== undefined &&
		job.failedAtStartMs === undefined &&
		seconds(job.startedAtMs, nowMs) <= windowSeconds
			? [seconds(job.createdAtMs, job.startedAtMs)]
			: [],
	);
	const timelyPickups = pickupWaits.filter(
		(wait) => wait < maxWaitSeconds,
	).length;
	const slowPickups = pickupWaits.length - timelyPickups;
	const abandonedAt = asking.flatMap((job) =>
		job.abandonedAtMs !== undefined &&
		seconds(job.abandonedAtMs, nowMs) <= windowSeconds &&
		seconds(job.createdAtMs, job.abandonedAtMs) >= maxWaitSeconds
			? [job.abandonedAtMs]
			: [],
	);
	const lastTimelyPickupAtMs = asking.reduce(
		(latest, job) =>
			job.startedAtMs !== undefined &&
			job.failedAtStartMs === undefined &&
			seconds(job.createdAtMs, job.startedAtMs) < maxWaitSeconds
				? Math.max(latest, job.startedAtMs)
				: latest,
		Number.NEGATIVE_INFINITY,
	);
	const failedAtStartAt = asking.flatMap((job) =>
		job.failedAtStartMs !== undefined &&
		seconds(job.failedAtStartMs, nowMs) <= windowSeconds
			? [job.failedAtStartMs]
			: [],
	);
	const lastSustainedAtMs = asking.reduce(
		(latest, job) =>
			job.startedAtMs !== undefined &&
			job.failedAtStartMs === undefined &&
			(job.finished === true ||
				seconds(job.startedAtMs, nowMs) > FAILED_AT_START_SECONDS)
				? Math.max(latest, job.startedAtMs)
				: latest,
		Number.NEGATIVE_INFINITY,
	);
	const counts = {
		timelyPickups,
		slowPickups,
		abandoned: abandonedAt.length,
		stuckWaiting,
		failedAtStart: failedAtStartAt.length,
	};
	const refusedSinceLastSustained = failedAtStartAt.filter(
		(at) => at > lastSustainedAtMs,
	).length;
	const abandonedSinceLastPickup = abandonedAt.some(
		(at) => at > lastTimelyPickupAtMs,
	);
	return {
		...classifyPoolHealth({
			timelyPickups,
			slowPickups,
			abandoned: abandonedAt.length,
			abandonedSinceLastPickup,
			stuckWaiting,
			refusedSinceLastSustained,
			queueReadable,
		}),
		...counts,
	};
}

export function trafficSample(runId: string, label: string): number {
	let hash = 0x811c9dc5;
	for (const char of `${runId}:${label}`) {
		hash ^= char.codePointAt(0) ?? 0;
		hash = Math.imul(hash, 0x01000193) >>> 0;
	}
	return hash / 0x1_0000_0000;
}

export function describePoolHealth(label: string, health: PoolHealth): string {
	return `${label} is ${health.state} (${Math.round(health.trafficShare * 100)}% of traffic: ${health.timelyPickups} timely, ${health.slowPickups} slow, ${health.abandoned} abandoned pickup(s) in the last ${SLOW_PICKUP_MEMORY_SECONDS / 60} minutes, ${health.stuckWaiting} job(s) waiting past the limit, ${health.failedAtStart} refused at start)`;
}

export function refusingJobs(load: LabelLoad, limits: RouteLimits): boolean {
	return (
		load.oldestWaitSeconds >= limits.maxWaitSeconds ||
		load.slowestRecentPickupSeconds >= limits.maxWaitSeconds ||
		load.queued >= limits.maxQueued
	);
}

/**
 * A backend is taking jobs when it has been seen to: a runner took a job
 * recently, and nothing says it is refusing them.
 *
 * Being seen to matters most. An empty queue says nothing: when the merge
 * queue was rebuilt, ten runs chose in the same second, each saw nothing
 * waiting for the fleet, and all ten were sent to a fleet that was taking
 * minutes to pick a job up. Without a recent pickup the answer is no, and the
 * run goes where jobs are known to start. The probe workflow keeps a pickup
 * on record while the backend is up.
 */
export function takingJobs(load: LabelLoad, limits: RouteLimits): boolean {
	return load.recentPickups > 0 && !refusingJobs(load, limits);
}

export function parseRouteMode(value: string | undefined): RouteMode {
	if (value === undefined) return "auto";
	const mode = ROUTE_MODES.find((candidate) => candidate === value.trim());
	if (!mode) throw new Error("unknown runner route");
	return mode;
}

function describeLoad(
	name: string,
	load: LabelLoad,
	slowPickupWindowSeconds = SLOW_PICKUP_MEMORY_SECONDS,
): string {
	const waiting =
		load.queued === 0
			? `${name} has nothing waiting`
			: `${name} has ${load.queued} waiting, the oldest for ${load.oldestWaitSeconds} s`;
	return load.recentPickups === 0
		? `${waiting}, and has not been seen to pick a job up in the last ${RECENT_PICKUP_SECONDS / 60} minutes`
		: `${waiting}, and in the last ${slowPickupWindowSeconds / 60} minutes took up to ${load.slowestRecentPickupSeconds} s to pick a job up`;
}

/**
 * The decision, from what the queue shows: the queue rule, which decides
 * whenever no routing slip can (R3), or the chosen fleet is not taking jobs.
 * `fleetLabel` is the label this run would
 * ask the fleet for (`hobo`, or `hobo-trunk` for trunk events); `localLabel`
 * and `githubLabel` are the committed `runnerRouting.labels`, the code's
 * defaults when left out.
 */
export function routeRunner(input: {
	mode: RunnerRouting["pin"];
	fleetLabel: string;
	localLabel?: string | undefined;
	githubLabel?: string | undefined;
	localEnrolled: boolean;
	limits: RouteLimits;
	fleet: LabelLoad;
	local: LabelLoad;
	/** Runs that started just ahead of this one and have not chosen a runner yet. */
	undecidedAhead: number;
	trunkPriority?: boolean | undefined;
	slowPickupWindowSeconds?: number | undefined;
}): RouteDecision {
	const { mode, fleetLabel, limits } = input;
	const localLabel = input.localLabel ?? LOCAL_HOST_RUNNER_LABEL;
	const githubLabel = input.githubLabel ?? DEFAULT_GITHUB_MACHINE_TYPE;
	if (mode === "fleet")
		return {
			tier: "fleet",
			runner: fleetLabel,
			reason: "routing is pinned to the fleet",
		};
	if (mode === "github")
		return {
			tier: "github",
			runner: githubLabel,
			reason: "routing is pinned to GitHub-hosted runners",
		};
	if (mode === "local")
		return {
			tier: "local",
			runner: localLabel,
			reason: "routing is pinned to the local box",
		};
	// A run that has not chosen yet is taken to choose a self-hosted runner.
	// Its jobs are not in the queue to be counted, and runs that start together
	// would otherwise all read the same empty queue and all choose the fleet.
	const first = input.trunkPriority === true || input.undecidedAhead === 0;
	const selected: RouteTier =
		first && takingJobs(input.fleet, limits)
			? "fleet"
			: input.localEnrolled && first && takingJobs(input.local, limits)
				? "local"
				: "github";
	const loads = [
		describeLoad("the fleet", input.fleet, input.slowPickupWindowSeconds),
		input.localEnrolled
			? describeLoad("the local box", input.local)
			: "no local box is enrolled",
		...(first
			? []
			: [
					`${input.undecidedAhead} run(s) started in the ${BURST_SECONDS} s before this one and have not chosen a runner yet`,
				]),
	].join("; ");
	if (selected === "fleet")
		return {
			tier: "fleet",
			runner: fleetLabel,
			reason: loads,
			refusedBy: "none",
		};
	return {
		tier: selected,
		runner: selected === "local" ? localLabel : githubLabel,
		reason: `${loads}; the limits are ${limits.maxWaitSeconds} s and ${limits.maxQueued} waiting`,
		refusedBy: "queue",
	};
}

/** A parsed JSON document: what GitHub answers with. */
export type { JsonValue };

function asList(value: JsonValue | undefined): readonly JsonValue[] {
	return Array.isArray(value) ? value : [];
}

export type ListedRun = Readonly<{
	id: number;
	createdAtMs: number;
	/** When the run last changed; for a finished run, when it finished. */
	updatedAtMs: number;
	finished: boolean;
	skipped: boolean;
	probe: boolean;
	headSha: string | undefined;
	path: string | undefined;
}>;

function listedRuns(runsPage: JsonValue): ListedRun[] {
	return asList(asObject(runsPage)?.workflow_runs).flatMap((entry) => {
		const run = asObject(entry);
		const id = asNumber(run?.id);
		if (!run || id === undefined) return [];
		const path = asText(run.path);
		return [
			{
				id,
				createdAtMs: Date.parse(asText(run.created_at) ?? ""),
				updatedAtMs: Date.parse(asText(run.updated_at) ?? ""),
				finished: asText(run.status) === "completed",
				skipped: asText(run.conclusion) === "skipped",
				probe: path === PROBE_WORKFLOW_PATH,
				headSha: asText(run.head_sha),
				path,
			},
		];
	});
}

/**
 * Runs GitHub has not finished, oldest first, from one page of the unfiltered
 * list. Probe runs are left out: they are read on their own, finished or not.
 */
export function unfinishedRunIds(
	runsPage: JsonValue,
	ownRunId: number,
): number[] {
	return listedRuns(runsPage)
		.filter((run) => !run.finished && !run.probe && run.id !== ownRunId)
		.map((run) => run.id)
		.sort((left, right) => left - right);
}

/** The newest probe runs on the page, newest first, whatever their state. */
export function probeRunIds(runsPage: JsonValue): number[] {
	return listedRuns(runsPage)
		.filter((run) => run.probe && !run.skipped)
		.map((run) => run.id)
		.sort((left, right) => right - left)
		.slice(0, MAX_PROBE_LOOKUPS);
}

/**
 * Runs that finished within the slow-pickup memory, the longest-running
 * first. Which runner a run used is not in the run list, but a run a slow
 * backend held up is one that took long.
 */
export function slowestFinishedRunIds(
	runsPage: JsonValue,
	ownRunId: number,
	nowMs: number,
): number[] {
	return listedRuns(runsPage)
		.filter(
			(run) =>
				run.finished &&
				!run.probe &&
				run.id !== ownRunId &&
				nowMs - run.updatedAtMs <= SLOW_PICKUP_MEMORY_SECONDS * 1000 &&
				run.updatedAtMs >= run.createdAtMs,
		)
		.sort(
			(left, right) =>
				right.updatedAtMs -
				right.createdAtMs -
				(left.updatedAtMs - left.createdAtMs),
		)
		.map((run) => run.id)
		.slice(0, MAX_FINISHED_LOOKUPS);
}

/**
 * Unfinished runs that started in the moments before this one, newest first.
 * Each may be about to put its jobs on the same runners this run is weighing.
 */
export function runsJustAhead(
	runsPage: JsonValue,
	ownRunId: number,
	nowMs: number,
): number[] {
	const runs = listedRuns(runsPage);
	const own = runs.find((run) => run.id === ownRunId);
	const ownCreatedAtMs =
		own && !Number.isNaN(own.createdAtMs) ? own.createdAtMs : nowMs;
	return runs
		.filter(
			(run) =>
				!run.finished &&
				!run.probe &&
				run.id < ownRunId &&
				ownCreatedAtMs - run.createdAtMs <= BURST_SECONDS * 1000 &&
				(!own ||
					((own.headSha === undefined || run.headSha !== own.headSha) &&
						run.path !== undefined &&
						ROUTED_WORKFLOW_PATHS.has(run.path))),
		)
		.map((run) => run.id)
		.sort((left, right) => right - left);
}

/**
 * Whether a run has chosen its runner. The route job is the first to finish
 * in a routed run, and the jobs that need it appear straight after; a run
 * with no finished job has not got that far.
 */
export function hasChosen(jobsPage: JsonValue): boolean {
	return asList(asObject(jobsPage)?.jobs).some(
		(job) => asText(asObject(job)?.status) === "completed",
	);
}

/**
 * The jobs on one page of a run's job list that say something about a
 * backend: those still queued, and those a runner has taken.
 */
export function seenJobs(jobsPage: JsonValue): SeenJob[] {
	return asList(asObject(jobsPage)?.jobs).flatMap((entry) => {
		const job = asObject(entry);
		const createdAtMs = Date.parse(asText(job?.created_at) ?? "");
		const runId = asNumber(job?.run_id);
		if (!job || runId === undefined || Number.isNaN(createdAtMs)) return [];
		const labels = asList(job.labels).flatMap((label) => asText(label) ?? []);
		if (asText(job.status) === "queued")
			return [{ runId, labels, createdAtMs }];
		const startedAtMs = Date.parse(asText(job.started_at) ?? "");
		const completedAtMs = Date.parse(asText(job.completed_at) ?? "");
		if (
			!asText(job.runner_name) &&
			asText(job.status) === "completed" &&
			asText(job.conclusion) === "cancelled" &&
			!Number.isNaN(completedAtMs)
		)
			return [{ runId, labels, createdAtMs, abandonedAtMs: completedAtMs }];
		if (!asText(job.runner_name) || Number.isNaN(startedAtMs)) return [];
		const runnerGroup = asText(job.runner_group_name);
		const started: SeenJob = runnerGroup
			? { runId, labels, createdAtMs, startedAtMs, runnerGroup }
			: { runId, labels, createdAtMs, startedAtMs };
		if (asText(job.status) !== "completed") return [started];
		return [
			asText(job.conclusion) === "failure" &&
			!Number.isNaN(completedAtMs) &&
			completedAtMs >= startedAtMs &&
			seconds(startedAtMs, completedAtMs) <= FAILED_AT_START_SECONDS
				? { ...started, finished: true, failedAtStartMs: completedAtMs }
				: { ...started, finished: true },
		];
	});
}

/** Oldest and newest alternately: old runs show long waits, new ones a queue filling up. */
export function lookupOrder(runIds: readonly number[]): number[] {
	const ordered: number[] = [];
	for (let low = 0, high = runIds.length - 1; low <= high; low++, high--) {
		ordered.push(runIds[low] ?? 0);
		if (high > low) ordered.push(runIds[high] ?? 0);
	}
	return ordered;
}

export type QueueReader = (path: string) => Promise<JsonValue>;

export type QueueView = Readonly<{
	jobs: readonly SeenJob[];
	/** Runs just ahead of this one that have not chosen a runner, or could not be read in time. */
	undecidedAhead: number;
	/** A probe run has not finished, so a pickup may be about to be recorded. */
	probeUnderway: boolean;
}>;

/**
 * Reads the queue: the newest probe runs, the finished runs that took
 * longest, then the runs that started just ahead of this one, then the rest
 * of the unfinished runs until every label
 * is seen refusing jobs or the lookups run out. The unfiltered run list is
 * used because the status-filtered one has gone on reporting no runs while
 * runs were queued.
 */
export async function observeQueue(input: {
	read: QueueReader;
	repository: string;
	ownRunId: number;
	labels: readonly string[];
	limits: RouteLimits;
	nowMs: number;
	ignoreQueuedCount?: boolean | undefined;
	slowPickupWindowSeconds?: number | undefined;
	/**
	 * Read this run's own jobs first. The route job leaves its run out: at that
	 * moment the run has queued nothing. A job asking again later in the run
	 * (the main gate's plan job, before its shards) has no fresher evidence
	 * than how long the run's own jobs have waited.
	 */
	includeOwnRun?: boolean | undefined;
	/** Read all bounded candidates even after current labels appear to refuse. */
	exhaustLookups?: boolean | undefined;
}): Promise<QueueView> {
	const limits = input.ignoreQueuedCount
		? { ...input.limits, maxQueued: Number.MAX_SAFE_INTEGER }
		: input.limits;
	const runsPage = await input.read(
		`/repos/${input.repository}/actions/runs?per_page=100`,
	);
	const jobsOf = (runId: number) =>
		input.read(
			`/repos/${input.repository}/actions/runs/${runId}/jobs?filter=latest&per_page=100`,
		);
	const probeWorkflowRuns = `/repos/${input.repository}/actions/workflows/${PROBE_WORKFLOW_PATH.split("/").at(-1)}/runs`;
	const probeWorkflowRunsPage = await input
		.read(`${probeWorkflowRuns}?per_page=${MAX_PROBE_LOOKUPS}`)
		.catch(() => null);
	const waitingProbeRunsPage = await input
		.read(`${probeWorkflowRuns}?status=queued&per_page=${MAX_PROBE_LOOKUPS}`)
		.catch(() => null);
	const probeRuns = [
		...new Set([
			...probeRunIds(runsPage),
			...probeRunIds(probeWorkflowRunsPage),
		]),
	]
		.sort((left, right) => right - left)
		.slice(0, MAX_PROBE_LOOKUPS);
	for (const runId of probeRunIds(waitingProbeRunsPage))
		if (!probeRuns.includes(runId)) probeRuns.push(runId);
	const seen: SeenJob[] = [];
	for (const runId of [
		...(input.includeOwnRun ? [input.ownRunId] : []),
		...probeRuns,
		...slowestFinishedRunIds(runsPage, input.ownRunId, input.nowMs),
	])
		seen.push(...seenJobs(await jobsOf(runId)));
	const ahead = runsJustAhead(runsPage, input.ownRunId, input.nowMs);
	const rest = lookupOrder(
		unfinishedRunIds(runsPage, input.ownRunId).filter(
			(runId) => !ahead.includes(runId),
		),
	);
	let undecidedAhead = ahead.length;
	for (const runId of [...ahead, ...rest].slice(0, MAX_RUN_LOOKUPS)) {
		const allRefusing = input.labels.every((label) =>
			refusingJobs(
				labelLoad(seen, label, input.nowMs, input.slowPickupWindowSeconds),
				limits,
			),
		);
		if (allRefusing && input.exhaustLookups !== true) break;
		const jobsPage = await jobsOf(runId);
		seen.push(...seenJobs(jobsPage));
		if (ahead.includes(runId) && hasChosen(jobsPage)) undecidedAhead -= 1;
	}
	return {
		jobs: seen,
		undecidedAhead,
		probeUnderway: [
			...listedRuns(runsPage),
			...listedRuns(probeWorkflowRunsPage),
			...listedRuns(waitingProbeRunsPage),
		].some((run) => run.probe && !run.finished),
	};
}

/**
 * Decides by the queue rule, and where a probe might still change the
 * answer, waits for it.
 *
 * A wait is worth it only for a backend that is preferred to the one chosen,
 * that no runner has been seen on, and that nothing says is refusing jobs,
 * while a probe is under way and no run ahead has yet to choose. Every other
 * case is decided at once.
 */
export async function chooseRunner(input: {
	observe: (nowMs: number) => Promise<QueueView>;
	now: () => number;
	sleep: (seconds: number) => Promise<void>;
	mode: RunnerRouting["pin"];
	fleetLabel: string;
	localLabel?: string | undefined;
	githubLabel?: string | undefined;
	localEnrolled: boolean;
	limits: RouteLimits;
	/** Confirm a fleet slip against the exact label before trusting it. */
	confirmFleet?: "open" | "busy" | undefined;
	trunkPriority?: boolean | undefined;
	ignoreQueuedCount?: boolean | undefined;
	slowPickupWindowSeconds?: number | undefined;
}): Promise<RouteDecision> {
	const { fleetLabel, localEnrolled, limits } = input;
	const localLabel = input.localLabel ?? LOCAL_HOST_RUNNER_LABEL;
	const fleetLimits = input.ignoreQueuedCount
		? { ...limits, maxQueued: Number.MAX_SAFE_INTEGER }
		: limits;
	const startMs = input.now();
	for (;;) {
		const nowMs = input.now();
		const view = await input.observe(nowMs);
		const fleet = labelLoad(
			view.jobs,
			fleetLabel,
			nowMs,
			input.slowPickupWindowSeconds,
		);
		const local = labelLoad(view.jobs, localLabel, nowMs);
		// Busy alone does not refuse a healthy fleet (R4). Unlike a fleet-open
		// claim, a busy claim is not contradicted merely by a full young queue.
		const confirmationLimits =
			input.confirmFleet === "busy"
				? { ...fleetLimits, maxQueued: Number.MAX_SAFE_INTEGER }
				: fleetLimits;
		if (
			input.confirmFleet &&
			(input.confirmFleet === "busy" || view.undecidedAhead === 0) &&
			takingJobs(fleet, confirmationLimits)
		)
			return {
				tier: "fleet",
				runner: fleetLabel,
				reason: describeLoad("the fleet", fleet, input.slowPickupWindowSeconds),
				refusedBy: "none",
			};
		const decision = routeRunner({
			mode: input.mode,
			fleetLabel,
			localLabel,
			githubLabel: input.githubLabel,
			localEnrolled,
			limits: fleetLimits,
			fleet,
			local,
			undecidedAhead: view.undecidedAhead,
			trunkPriority: input.trunkPriority,
			slowPickupWindowSeconds: input.slowPickupWindowSeconds,
		});
		const unseenFleet =
			fleet.recentPickups === 0 && !refusingJobs(fleet, fleetLimits);
		const unseenLocal =
			local.recentPickups === 0 && !refusingJobs(local, limits);
		const probeMayHelp =
			view.probeUnderway &&
			view.undecidedAhead === 0 &&
			((decision.tier !== "fleet" && unseenFleet) ||
				(decision.tier === "github" && localEnrolled && unseenLocal));
		const waitedSeconds = seconds(startMs, nowMs);
		if (!probeMayHelp) return decision;
		if (waitedSeconds + PROBE_POLL_SECONDS > PROBE_WAIT_SECONDS)
			return {
				...decision,
				reason: `${decision.reason}; waited ${waitedSeconds} s for the probe to be picked up`,
			};
		await input.sleep(PROBE_POLL_SECONDS);
	}
}

export const MERGE_GROUP_FLEET_CONFIRM_SECONDS = 90;

export async function confirmMergeGroupFabricFleet(input: {
	fleetDecision: RouteDecision;
	observe: (nowMs: number) => Promise<QueueView>;
	now: () => number;
	sleep: (seconds: number) => Promise<void>;
	fleetLabel: string;
	githubLabel: string;
	limits: RouteLimits;
	slowPickupWindowSeconds: number;
}): Promise<RouteDecision> {
	const admissionLimits = {
		...input.limits,
		maxWaitSeconds: Math.min(
			input.limits.maxWaitSeconds,
			MERGE_GROUP_FLEET_CONFIRM_SECONDS,
		),
		maxQueued: Number.MAX_SAFE_INTEGER,
	};
	const startedAtMs = input.now();
	const hosted = (outcome: string): RouteDecision => ({
		tier: "github",
		runner: input.githubLabel,
		reason: `merge-group trunk confirmation ${outcome}`,
		refusedBy: "queue",
		slip: input.fleetDecision.slip,
	});
	for (let poll = 0; ; poll += 1) {
		const nowMs = input.now();
		const waitedSeconds = seconds(startedAtMs, nowMs);
		if (waitedSeconds >= MERGE_GROUP_FLEET_CONFIRM_SECONDS)
			return hosted(
				`timed out after ${waitedSeconds} s without a healthy trunk pickup`,
			);
		let view: QueueView;
		try {
			view = await input.observe(nowMs);
		} catch (error) {
			return hosted(
				`could not read the queue (${error instanceof Error ? error.message : "unknown error"})`,
			);
		}
		const observedAtMs = input.now();
		const observedWaitSeconds = seconds(startedAtMs, observedAtMs);
		if (observedWaitSeconds >= MERGE_GROUP_FLEET_CONFIRM_SECONDS)
			return hosted(
				`timed out after ${observedWaitSeconds} s without a healthy trunk pickup`,
			);
		const fleet = labelLoad(
			view.jobs,
			input.fleetLabel,
			observedAtMs,
			input.slowPickupWindowSeconds,
		);
		if (takingJobs(fleet, admissionLimits))
			return {
				...input.fleetDecision,
				reason: `${input.fleetDecision.reason}; merge-group trunk confirmation observed ${describeLoad("the fleet", fleet, input.slowPickupWindowSeconds)}`,
				refusedBy: "none",
			};
		if (refusingJobs(fleet, admissionLimits))
			return hosted("found the trunk fleet refusing jobs");
		if (poll > 0) await input.sleep(PROBE_POLL_SECONDS);
	}
}

export const MERGE_GROUP_HOSTED_LIMITS: RouteLimits = {
	maxWaitSeconds: 90,
	maxQueued: 3,
};

export function mergeGroupHostedHasIdleCapacity(
	load: LabelLoad,
	limits: RouteLimits = MERGE_GROUP_HOSTED_LIMITS,
): boolean {
	return load.queued === 0 && !refusingJobs(load, limits);
}

export function prBatchHostedHasIdleCapacity(
	load: LabelLoad,
	limits: RouteLimits = MERGE_GROUP_HOSTED_LIMITS,
): boolean {
	return load.queued === 0 && !refusingJobs(load, limits);
}

// public-contract: the Agent37 on-demand overflow runs-on label, emitted on pool saturation only when its fetched runner page shows an online runner.
// public-contract: host node CPU used percent above which the hobo pool counts as saturated.
export const HOBO_POOL_CPU_SATURATED_ABOVE_PERCENT = 90;
// public-contract: the optional repository variable naming the hobo pool host's CPU used percent, read through GitHub's API with the job's own token (never an environment variable, ADR-0181 rule R2).
export const HOBO_CI_NODE_CPU_PERCENT_VARIABLE = "HOBO_CI_NODE_CPU_PERCENT";

export type FleetPoolRunners = Readonly<{
	online: number;
	busy: number;
}>;

export function fleetPoolRunners(
	runnersPage: JsonValue,
	label: string,
): FleetPoolRunners | undefined {
	const wanted = label.trim().toLowerCase();
	if (!wanted) return undefined;
	const entries = asObject(runnersPage)?.runners;
	if (!Array.isArray(entries)) return undefined;
	let online = 0;
	let busy = 0;
	for (const entry of entries) {
		const runner = asObject(entry);
		const status = asText(runner?.status);
		if (
			!runner ||
			status === undefined ||
			(runner.busy !== true && runner.busy !== false)
		)
			return undefined;
		const labels = asList(runner.labels).flatMap(
			(name) => asText(asObject(name)?.name) ?? [],
		);
		if (!labels.some((name) => name.trim().toLowerCase() === wanted)) continue;
		if (status === "online") {
			online += 1;
			if (runner.busy) busy += 1;
		}
	}
	return { online, busy };
}

export function parseNodeCpuPercent(
	value: string | undefined,
): number | undefined {
	const text = value?.trim();
	if (!text || !/^\d+$/u.test(text)) return undefined;
	const percent = Number(text);
	return Number.isSafeInteger(percent) ? percent : undefined;
}

export type HoboPoolSaturation = Readonly<{
	saturated: boolean;
	summary: string;
}>;

export function hoboPoolSaturation(input: {
	runners: FleetPoolRunners | undefined;
	cpuPercent: number | undefined;
	label: string;
}): HoboPoolSaturation {
	const parts = [
		...(input.runners
			? [
					`${input.runners.busy} of ${input.runners.online} online ${input.label} runners busy`,
				]
			: []),
		...(input.cpuPercent !== undefined
			? [`host node CPU ${input.cpuPercent}%`]
			: []),
	];
	const busyPool =
		input.runners !== undefined &&
		input.runners.online > 0 &&
		input.runners.busy === input.runners.online;
	const highCpu =
		input.cpuPercent !== undefined &&
		input.cpuPercent > HOBO_POOL_CPU_SATURATED_ABOVE_PERCENT;
	if (busyPool || highCpu)
		return {
			saturated: true,
			summary: `the ${input.label} pool has no idle capacity (${parts.join("; ")})`,
		};
	if (input.runners !== undefined && input.runners.online === 0)
		return {
			saturated: false,
			summary: `the ${input.label} pool has 0 online runners on a readable page (ephemeral JIT idle is normal; saturation not asserted)`,
		};
	if (parts.length > 0)
		return {
			saturated: false,
			summary: `the ${input.label} pool is not saturated (${parts.join("; ")})`,
		};
	return {
		saturated: false,
		summary: `${input.label} pool saturation unknown (repository runner list unreadable; host node CPU unknown)`,
	};
}

export type HoboPoolObservation = Readonly<{
	saturation: HoboPoolSaturation;
	poolRunners: FleetPoolRunners | undefined;
	readable: boolean;
}>;

export async function observeHoboPoolSaturation(input: {
	read: QueueReader;
	repository: string;
	label: string;
}): Promise<HoboPoolObservation> {
	const runnersPage = await input
		.read(`/repos/${input.repository}/actions/runners?per_page=100`)
		.catch(() => null);
	const runners = fleetPoolRunners(runnersPage, input.label);
	const cpuPercent = await readNodeCpuPercent(
		input.read,
		input.repository,
	).catch(() => undefined);
	return {
		saturation: hoboPoolSaturation({
			runners,
			cpuPercent,
			label: input.label,
		}),
		poolRunners: runners,
		readable: Array.isArray(asObject(runnersPage)?.runners),
	};
}

function idleRunnerUnavailable(
	runners: FleetPoolRunners | undefined,
	label: string,
): string | undefined {
	if (runners !== undefined && runners.online > runners.busy) return undefined;
	return `no idle ${label} runner was verified on the fetched runner page`;
}

export function idleRunnerOnPage(
	runnersPage: JsonValue,
	labels: readonly string[],
): string | undefined {
	return labels.find(
		(label) =>
			idleRunnerUnavailable(fleetPoolRunners(runnersPage, label), label) ===
			undefined,
	);
}

export type SpendBasis = "prepaid-wallet" | "prepaid-host" | "metered";

export type ExternalProviderSpend = Readonly<{
	basis: SpendBasis;
	publicRepositories: boolean;
	tier: RouteTier;
}>;

// public-contract: how each external runner provider is paid for, which decides whether the route job may spend there without a verified prepaid balance.
export const EXTERNAL_PROVIDER_SPEND = {
	agent37: {
		basis: "prepaid-wallet",
		publicRepositories: true,
		tier: "agent37",
	},
	arc: { basis: "prepaid-host", publicRepositories: true, tier: "external" },
	jog: { basis: "prepaid-wallet", publicRepositories: false, tier: "external" },
	boat: { basis: "prepaid-wallet", publicRepositories: true, tier: "boat" },
	blacksmith: { basis: "metered", publicRepositories: true, tier: "external" },
	depot: { basis: "metered", publicRepositories: true, tier: "external" },
} as const satisfies Readonly<Record<string, ExternalProviderSpend>>;

export function externalProviderSpend(
	provider: string,
): ExternalProviderSpend | undefined {
	return Object.entries(EXTERNAL_PROVIDER_SPEND).find(
		([name]) => name === provider,
	)?.[1];
}

export type ExternalCandidate = Readonly<{
	id: string;
	provider: string;
	label: string;
	tier: RouteTier;
	basis: SpendBasis;
	publicRepositories: boolean;
	concurrency?: number | undefined;
	includedMinutesPerMonth?: number | undefined;
	sharedLabels?: readonly string[] | undefined;
}>;

const EXTERNAL_LABEL = /^[a-z0-9][a-z0-9.-]{0,63}$/u;

function parseConfig(config: string | undefined): JsonObject | undefined {
	return asObject(parseJson(config ?? ""));
}

export function externalPoolProvider(
	config: string | undefined,
	pool: RunnerRoutingPool,
): "arc" | "agent37" | undefined {
	return poolProvider(parseConfig(config), pool);
}

function poolProvider(
	parsed: JsonObject | undefined,
	pool: RunnerRoutingPool,
): "arc" | "agent37" | undefined {
	const environments = asObject(parsed?.environments);
	const kinds = new Set<"arc" | "agent37">();
	for (const environment of Object.values(environments ?? {})) {
		for (const entry of asList(
			asObject(asObject(environment)?.policy)?.providers,
		)) {
			const provider = asObject(entry);
			if (
				!provider ||
				provider.enabled === false ||
				asText(provider.runsOn) !== pool.labels[0]
			)
				continue;
			if (provider.kind === "agent37") kinds.add("agent37");
			if (
				provider.kind === "kubernetes" &&
				asObject(provider.scaleSet) !== undefined
			)
				kinds.add("arc");
		}
	}
	return kinds.size === 1 ? [...kinds][0] : undefined;
}

export function externalCandidates(
	config: string | undefined,
	pools: readonly RunnerRoutingPool[],
): ExternalCandidate[] {
	return candidatesFrom(parseConfig(config), pools);
}

function candidatesFrom(
	parsed: JsonObject | undefined,
	pools: readonly RunnerRoutingPool[],
): ExternalCandidate[] {
	const candidates: ExternalCandidate[] = [];
	const add = (
		id: string,
		provider: string,
		label: string,
		elastic: Pick<
			ExternalCandidate,
			"concurrency" | "includedMinutesPerMonth" | "sharedLabels"
		> = {},
	) => {
		const spend = externalProviderSpend(provider);
		if (
			!spend ||
			!EXTERNAL_LABEL.test(label) ||
			candidates.some((candidate) => candidate.label === label)
		)
			return;
		candidates.push({ id, provider, label, ...spend, ...elastic });
	};
	for (const [index, pool] of pools.entries()) {
		const provider = poolProvider(parsed, pool);
		if (
			provider &&
			Number.isSafeInteger(pool.maxRunners) &&
			pool.maxRunners >= 1 &&
			pool.labels[0]
		)
			add(`external-pool:${index}`, provider, pool.labels[0], {
				concurrency: pool.maxRunners,
			});
	}
	const integrations = asList(parsed?.integrations);
	for (const entry of integrations) {
		const integration = asObject(entry);
		const id = asText(integration?.id);
		const provider = asText(integration?.provider);
		if (!integration || !id || !provider || integration.enabled === false)
			continue;
		const integrationLabels = [
			...new Set(
				asList(integration.runsOn)
					.flatMap((value) => asText(value) ?? [])
					.filter(
						(label) =>
							EXTERNAL_LABEL.test(label) &&
							!candidates.some((candidate) => candidate.label === label),
					),
			),
		];
		const elastic = {
			concurrency:
				wholeNumber(integration.maxConcurrency, 1) ??
				DEFAULT_INTEGRATION_CONCURRENCY,
			includedMinutesPerMonth: wholeNumber(
				integration.includedMinutesPerMonth,
				0,
			),
			...(integrationLabels.length > 1
				? { sharedLabels: integrationLabels }
				: undefined),
		};
		for (const label of integrationLabels)
			add(`integration:${id}`, provider, label, elastic);
	}
	return candidates;
}

export type PrepaidObservation = Readonly<{
	minutesRemaining: number;
	observedAtMs: number;
	lastPickupAtMs?: number | undefined;
}>;

export type PrepaidObserver = (
	candidate: ExternalCandidate,
) => Promise<PrepaidObservation | undefined>;

export const PREPAID_EVIDENCE_MAX_AGE_MS = 3 * 60 * 60 * 1000;

export type PrepaidRefusal =
	| "unverified"
	| "observer-failed"
	| "exhausted"
	| "stale"
	| "public-repository";

export type PrepaidVerdict =
	| Readonly<{
			eligible: true;
			minutesRemaining: number | undefined;
			lastPickupAtMs?: number | undefined;
	  }>
	| Readonly<{ eligible: false; why: PrepaidRefusal }>;

export async function prepaidVerdict(
	candidate: ExternalCandidate,
	input: Readonly<{
		observe?: PrepaidObserver | undefined;
		now: () => number;
		publicRepository: boolean;
	}>,
): Promise<PrepaidVerdict> {
	if (input.publicRepository && !candidate.publicRepositories)
		return { eligible: false, why: "public-repository" };
	if (candidate.basis === "prepaid-host")
		return { eligible: true, minutesRemaining: undefined };
	const byBasis = (): PrepaidVerdict =>
		candidate.basis === "prepaid-wallet"
			? { eligible: true, minutesRemaining: undefined }
			: { eligible: false, why: "unverified" };
	if (!input.observe) return byBasis();
	let observation: PrepaidObservation | undefined;
	try {
		observation = await input.observe(candidate);
	} catch {
		return { eligible: false, why: "observer-failed" };
	}
	if (observation === undefined) return byBasis();
	const { minutesRemaining, observedAtMs, lastPickupAtMs } = observation;
	const nowMs = input.now();
	if (
		!Number.isSafeInteger(minutesRemaining) ||
		minutesRemaining < 0 ||
		!Number.isSafeInteger(observedAtMs)
	)
		return { eligible: false, why: "observer-failed" };
	if (
		observedAtMs > nowMs ||
		nowMs - observedAtMs > PREPAID_EVIDENCE_MAX_AGE_MS
	)
		return { eligible: false, why: "stale" };
	if (minutesRemaining < 1) return { eligible: false, why: "exhausted" };
	return lastPickupAtMs !== undefined && Number.isSafeInteger(lastPickupAtMs)
		? { eligible: true, minutesRemaining, lastPickupAtMs }
		: { eligible: true, minutesRemaining };
}

export type ExternalCapacity = Readonly<{
	candidate: ExternalCandidate;
	idleRunners: number;
	minutesRemaining: number | undefined;
	onDemand?: boolean | undefined;
	trafficShare?: number | undefined;
}>;

export function rankExternalCapacity(
	entries: readonly ExternalCapacity[],
): ExternalCapacity[] {
	return entries
		.map((entry, index) => ({ entry, index }))
		.sort(
			(left, right) =>
				Number(left.entry.onDemand === true) -
					Number(right.entry.onDemand === true) ||
				right.entry.idleRunners * (right.entry.trafficShare ?? 1) -
					left.entry.idleRunners * (left.entry.trafficShare ?? 1) ||
				(right.entry.minutesRemaining ?? 0) -
					(left.entry.minutesRemaining ?? 0) ||
				left.index - right.index,
		)
		.map(({ entry }) => entry);
}

export type EqualCapacityPool = Readonly<{
	id: string;
	label: string;
	tier: RouteTier;
	freeSlots: number;
	reason: string;
}>;

export function pickEqualCapacityPool(
	pools: readonly EqualCapacityPool[],
	runId: string,
): EqualCapacityPool | undefined {
	const choice = choosePool(
		pools.map((pool) => ({ ...pool, health: "healthy" as const })),
		drawFor(runId),
	);
	return choice.kind === "pool" ? choice.pool : undefined;
}

export const DEFAULT_INTEGRATION_CONCURRENCY = 2;
export const ON_DEMAND_PICKUP_MAX_AGE_MS = 26 * 60 * 60 * 1000;
export const LEDGER_SCAN_INTERVAL_MS = 75 * 60 * 1000;
export const LEDGER_MAX_AGE_MS = PREPAID_EVIDENCE_MAX_AGE_MS;
export const LEDGER_RESERVE_MINUTES_PER_SLOT = 120;
export const PROVIDER_LEDGER_REF = "refs/hobo/provider-ledger";
export const PROVIDER_LEDGER_KIND = "hobo-provider-ledger";

export function wholeNumber(
	value: JsonValue | undefined,
	min: number,
): number | undefined {
	const number = asNumber(value);
	return number !== undefined && Number.isSafeInteger(number) && number >= min
		? number
		: undefined;
}

export type ProviderLedgerEntry = Readonly<{
	minutes: number;
	lastPickupAtMs?: number | undefined;
}>;

export type ProviderLedger = Readonly<{
	month: string;
	observedAtMs: number;
	labels: Readonly<Record<string, ProviderLedgerEntry>>;
}>;

export function utcMonth(ms: number): string {
	return new Date(ms).toISOString().slice(0, 7);
}

export function parseProviderLedger(text: string): ProviderLedger | undefined {
	const body = asObject(parseJson(text));
	const month = asText(body?.month);
	const observedAtMs = wholeNumber(body?.observedAtMs, 0);
	const labels = asObject(body?.labels);
	if (
		body?.v !== 1 ||
		body.kind !== PROVIDER_LEDGER_KIND ||
		!month ||
		!/^\d{4}-\d{2}$/u.test(month) ||
		observedAtMs === undefined ||
		!labels
	)
		return undefined;
	const entries: Record<string, ProviderLedgerEntry> = {};
	for (const [label, value] of Object.entries(labels)) {
		const entry = asObject(value);
		const minutes = wholeNumber(entry?.minutes, 0);
		if (minutes === undefined || !EXTERNAL_LABEL.test(label)) return undefined;
		const lastPickupAtMs = wholeNumber(entry?.lastPickupAtMs, 0);
		entries[label] =
			lastPickupAtMs === undefined ? { minutes } : { minutes, lastPickupAtMs };
	}
	return { month, observedAtMs, labels: entries };
}

export function ledgerReservePerSlot(ageMs: number): number {
	return Math.ceil(
		(LEDGER_RESERVE_MINUTES_PER_SLOT *
			Math.max(ageMs, LEDGER_SCAN_INTERVAL_MS)) /
			LEDGER_SCAN_INTERVAL_MS,
	);
}

export function ledgerObservation(
	candidate: ExternalCandidate,
	ledger: ProviderLedger,
	nowMs: number,
): PrepaidObservation {
	if (candidate.includedMinutesPerMonth === undefined)
		throw new Error(`${candidate.label} records no included minutes`);
	if (ledger.month !== utcMonth(nowMs))
		throw new Error(`the provider ledger is for ${ledger.month}`);
	if (
		ledger.observedAtMs > nowMs ||
		nowMs - ledger.observedAtMs > LEDGER_MAX_AGE_MS
	)
		throw new Error("the provider ledger is too old to spend");
	const labels = candidate.sharedLabels ?? [candidate.label];
	const used = labels.reduce((sum, label) => {
		const entry = ledger.labels[label];
		if (entry === undefined)
			throw new Error(`the provider ledger does not count ${label}`);
		return sum + entry.minutes;
	}, 0);
	const reserve =
		(candidate.concurrency ?? DEFAULT_INTEGRATION_CONCURRENCY) *
		ledgerReservePerSlot(nowMs - ledger.observedAtMs);
	return {
		minutesRemaining: Math.max(
			0,
			candidate.includedMinutesPerMonth - used - reserve,
		),
		observedAtMs: ledger.observedAtMs,
		lastPickupAtMs: ledger.labels[candidate.label]?.lastPickupAtMs,
	};
}

export function providerLedgerObserver(input: {
	readLedger: () => Promise<string | undefined>;
	now: () => number;
}): PrepaidObserver {
	let ledger: Promise<ProviderLedger | undefined> | undefined;
	return async (candidate) => {
		if (candidate.basis !== "metered" || candidate.concurrency === undefined)
			return undefined;
		ledger ??= input
			.readLedger()
			.then((text) =>
				text === undefined ? undefined : parseProviderLedger(text),
			);
		const read = await ledger;
		if (!read) throw new Error("no valid provider ledger");
		return ledgerObservation(candidate, read, input.now());
	};
}

function idleRunnerCount(runners: FleetPoolRunners | undefined): number {
	return runners === undefined ? 0 : Math.max(0, runners.online - runners.busy);
}

export const UNREADABLE_RUNNER_PAGE_SLOTS = 1;
export const BATCH_WAVE_LIMIT = 2;
export const BATCH_DEMAND_RUNS = 5;
export const ROUTE_JOB_NAME = "Route runners";

export type BatchDemand = Readonly<{
	jobs: number;
	idleAlternative: boolean;
}>;

export function batchJobCount(jobsPage: JsonValue): number {
	return asList(asObject(jobsPage)?.jobs).filter((entry) => {
		const job = asObject(entry);
		return (
			job !== undefined &&
			asText(job.name) !== ROUTE_JOB_NAME &&
			asList(job.labels).length > 0 &&
			asText(job.conclusion) !== "skipped"
		);
	}).length;
}

export async function readBatchDemand(input: {
	read: QueueReader;
	repository: string;
	workflow: string;
	event: string;
	ownRunId: number;
}): Promise<number | undefined> {
	const page = await input.read(
		`/repos/${input.repository}/actions/workflows/${input.workflow}/runs?event=${input.event}&per_page=${BATCH_DEMAND_RUNS + 1}`,
	);
	const runIds = asList(asObject(page)?.workflow_runs)
		.flatMap((entry) => {
			const run = asObject(entry);
			const id = asNumber(run?.id);
			return id !== undefined &&
				id !== input.ownRunId &&
				asText(run?.event) === input.event
				? [id]
				: [];
		})
		.slice(0, BATCH_DEMAND_RUNS);
	let most = 0;
	for (const runId of runIds)
		most = Math.max(
			most,
			batchJobCount(
				await input.read(
					`/repos/${input.repository}/actions/runs/${runId}/jobs?filter=latest&per_page=100`,
				),
			),
		);
	return most > 0 ? most : undefined;
}

function registeredIdleSlots(
	runnersPage: JsonValue,
	runners: FleetPoolRunners | undefined,
	queueReadable: boolean,
): number {
	if (Array.isArray(asObject(runnersPage)?.runners))
		return idleRunnerCount(runners);
	return queueReadable ? UNREADABLE_RUNNER_PAGE_SLOTS : 0;
}

export type SelfHostedPoolsInput = Readonly<{
	read: QueueReader;
	repository: string;
	ownRunId: number;
	now: () => number;
	fleetLabel: string | undefined;
	localLabel?: string | undefined;
	peerPools?: readonly Readonly<{ label: string; tier: RouteTier }>[];
	candidates: readonly ExternalCandidate[];
	limits: RouteLimits;
	publicRepository: boolean;
	observePrepaid?: PrepaidObserver | undefined;
	authorizePrepaid?: ((runner: string) => Promise<boolean>) | undefined;
	runId?: string | undefined;
	admitOnDemand?: boolean | undefined;
	batch?: BatchDemand | undefined;
	sampleUnpickedIntegrations?: boolean | undefined;
	minHealth?: MergeGroupPoolHealth | undefined;
}>;

export async function selfHostedLadder(
	input: SelfHostedPoolsInput,
): Promise<RouteDecision | undefined> {
	return decideAmongPools(
		await authorizeObservedPools(
			await observeSelfHostedPools(input),
			input.authorizePrepaid,
		),
		input.runId ?? String(input.ownRunId),
	);
}

export function decideAmongPools(
	observations: readonly PoolObservation<RouteTier>[],
	runKey: string,
): RouteDecision | undefined {
	const choice = choosePool(observations, drawFor(runKey));
	if (choice.kind === "hosted") return undefined;
	const chosen = choice.pool;
	return {
		tier: chosen.tier,
		runner: chosen.label,
		reason: `capacity chose ${chosen.label} (${chosen.freeSlots} of ${choice.totalFreeSlots} free slot(s) across ${choice.eligible.length} ${chosen.standing} pool(s)); ${chosen.reason}`,
		refusedBy: "none",
	};
}

export async function observeSelfHostedPools(
	input: SelfHostedPoolsInput,
): Promise<PoolObservation<RouteTier>[]> {
	const nowMs = input.now();
	const runnersPage = await input
		.read(`/repos/${input.repository}/actions/runners?per_page=100`)
		.catch(() => null);
	const ladderLimits = { ...input.limits, maxQueued: Number.MAX_SAFE_INTEGER };
	const labels = [
		...(input.fleetLabel ? [input.fleetLabel] : []),
		...(input.localLabel ? [input.localLabel] : []),
		...(input.peerPools ?? []).map((pool) => pool.label),
		...input.candidates.flatMap(
			(candidate) => candidate.sharedLabels ?? [candidate.label],
		),
	];
	const view =
		labels.length === 0
			? { jobs: [], undecidedAhead: 0 }
			: await observeQueue({
					read: input.read,
					repository: input.repository,
					ownRunId: input.ownRunId,
					labels,
					limits: ladderLimits,
					nowMs: nowMs,
					exhaustLookups: true,
					slowPickupWindowSeconds: RECENT_PICKUP_SECONDS,
				}).catch(() => undefined);
	const jobs: readonly SeenJob[] | undefined = view?.jobs;
	const batchesDeciding = 1 + (view?.undecidedAhead ?? 0);
	const batchJobs =
		input.batch === undefined ? undefined : input.batch.jobs * batchesDeciding;
	const takingLabel = (label: string) =>
		takingJobs(
			labelLoad(jobs ?? [], label, nowMs, RECENT_PICKUP_SECONDS),
			ladderLimits,
		);
	const freeOnDemandSlots = (slots: number, candidate: ExternalCandidate) => {
		const { label } = candidate;
		if (jobs === undefined) return 0;
		const load = {
			...labelLoad(jobs, label, nowMs),
			slowestRecentPickupSeconds: 0,
		};
		const held = (candidate.sharedLabels ?? [label]).reduce(
			(sum, sibling) =>
				sum +
				labelLoad(jobs, sibling, nowMs).queued +
				runningJobs(jobs, sibling),
			0,
		);
		return refusingJobs(load, { ...input.limits, maxQueued: slots })
			? 0
			: Math.max(0, slots - held);
	};
	const externalIdle = (
		candidate: ExternalCandidate,
		onPage: number,
	): Pick<ExternalCapacity, "idleRunners" | "onDemand"> => {
		const slots = candidate.concurrency;
		const taking = takingLabel(candidate.label);
		if (slots === undefined)
			return {
				idleRunners: onPage > 0 ? onPage : Number(taking),
				onDemand: false,
			};
		const free = freeOnDemandSlots(slots, candidate);
		if (onPage > 0)
			return { idleRunners: Math.min(onPage, free), onDemand: false };
		if (taking && candidate.id.startsWith("integration:"))
			return { idleRunners: Math.min(1, free), onDemand: false };
		return {
			idleRunners: taking || input.admitOnDemand === true ? free : 0,
			onDemand: true,
		};
	};
	const runKey = input.runId ?? String(input.ownRunId);
	const observations: PoolObservation<RouteTier>[] = [];
	const pageReadable = Array.isArray(asObject(runnersPage)?.runners);
	const observed = (label: string, health: PoolHealth) => ({
		health: health.state,
		idleOnPage: pageReadable
			? idleRunnerCount(fleetPoolRunners(runnersPage, label))
			: 0,
		trafficShare: health.trafficShare,
		sample: trafficSample(runKey, label),
	});
	const consider = (
		id: string,
		label: string,
		tier: RouteTier,
		freeSlots: number,
		reason: string,
		standing: ReturnType<typeof observed>,
		measured: PoolHealthState,
		claimsCounted = false,
	) => {
		if (!meetsHealthTier(measured, input.minHealth)) {
			observations.push({
				id,
				label,
				tier,
				freeSlots: 0,
				reason: `${label} is ${measured}, below the ${input.minHealth} merge-group tier`,
				...standing,
				priceClass: tier === "fleet" || tier === "local" ? "free" : "prepaid",
			});
			return;
		}
		let available = freeSlots;
		let explanation = reason;
		if (batchJobs !== undefined && freeSlots > 0) {
			const claimed = claimsCounted
				? 0
				: labelLoad(jobs ?? [], label, nowMs).queued;
			available = Math.max(0, freeSlots - claimed);
			if (available * BATCH_WAVE_LIMIT < batchJobs) {
				console.log(
					`${label} cannot absorb the batch${input.batch?.idleAlternative === true ? " while an idle alternative exists" : ""}: ${freeSlots} free slot(s), ${claimed} already claimed by waiting jobs, would take more than ${BATCH_WAVE_LIMIT} waves for ${batchJobs} job(s) from ${batchesDeciding} batch(es) deciding now`,
				);
				available = 0;
			} else if (claimed > 0) {
				explanation = `${reason}, ${claimed} claimed by waiting jobs`;
			}
		}
		observations.push({
			id,
			label,
			tier,
			freeSlots: available,
			reason: explanation,
			...standing,
			priceClass: tier === "fleet" || tier === "local" ? "free" : "prepaid",
		});
	};
	if (input.fleetLabel) {
		const fleet = input.fleetLabel;
		const poolRunners = fleetPoolRunners(runnersPage, fleet);
		const cpuPercent = await readNodeCpuPercent(
			input.read,
			input.repository,
		).catch(() => undefined);
		const saturation = hoboPoolSaturation({
			runners: poolRunners,
			cpuPercent,
			label: fleet,
		});
		const health = poolHealth(
			jobs ?? [],
			fleet,
			nowMs,
			input.limits.maxWaitSeconds,
			SLOW_PICKUP_MEMORY_SECONDS,
			jobs !== undefined,
		);
		const fleetIdle = registeredIdleSlots(
			runnersPage,
			poolRunners,
			jobs !== undefined,
		);
		const free = saturation.saturated ? 0 : fleetIdle;
		consider(
			`fleet:${fleet}`,
			fleet,
			"fleet",
			free,
			`${fleet} has ${free} idle runner(s)`,
			observed(fleet, health),
			health.state,
		);
	}
	if (input.localLabel) {
		const local = input.localLabel;
		const health = poolHealth(
			jobs ?? [],
			local,
			nowMs,
			input.limits.maxWaitSeconds,
			SLOW_PICKUP_MEMORY_SECONDS,
			jobs !== undefined,
		);
		const free = Array.isArray(asObject(runnersPage)?.runners)
			? idleRunnerCount(fleetPoolRunners(runnersPage, local))
			: health.state === "healthy"
				? UNREADABLE_RUNNER_PAGE_SLOTS
				: 0;
		consider(
			`local:${local}`,
			local,
			"local",
			free,
			`${local} has ${free} idle runner(s)`,
			observed(local, health),
			health.state,
		);
	}
	for (const peer of input.peerPools ?? []) {
		if (peer.label === input.fleetLabel || peer.label === input.localLabel)
			continue;
		const health = poolHealth(
			jobs ?? [],
			peer.label,
			nowMs,
			input.limits.maxWaitSeconds,
			SLOW_PICKUP_MEMORY_SECONDS,
			jobs !== undefined,
		);
		const poolRunners = fleetPoolRunners(runnersPage, peer.label);
		const cpuPercent =
			peer.tier === "fleet"
				? await readNodeCpuPercent(input.read, input.repository).catch(
						() => undefined,
					)
				: undefined;
		const saturated =
			peer.tier === "fleet" &&
			hoboPoolSaturation({
				runners: poolRunners,
				cpuPercent,
				label: peer.label,
			}).saturated;
		const peerIdle = registeredIdleSlots(
			runnersPage,
			poolRunners,
			jobs !== undefined,
		);
		const free = saturated ? 0 : peerIdle;
		consider(
			`${peer.tier}:${peer.label}`,
			peer.label,
			peer.tier,
			free,
			`${peer.label} has ${free} idle runner(s)`,
			observed(peer.label, health),
			health.state,
		);
	}
	const refuse = (candidate: ExternalCandidate, why: string) =>
		console.log(
			`::warning title=hobo-ci-prepaid-refusal::${escapeCommand(
				JSON.stringify({
					v: 1,
					provider: candidate.provider,
					runner: candidate.label,
					runId: input.runId ?? "unknown",
					why,
				}),
			)}`,
		);
	for (const candidate of input.candidates) {
		const load = labelLoad(
			jobs ?? [],
			candidate.label,
			nowMs,
			RECENT_PICKUP_SECONDS,
		);
		const onPage = idleRunnerCount(
			fleetPoolRunners(runnersPage, candidate.label),
		);
		const { idleRunners, onDemand } = externalIdle(candidate, onPage);
		const health = poolHealth(
			jobs ?? [],
			candidate.label,
			nowMs,
			input.limits.maxWaitSeconds,
			SLOW_PICKUP_MEMORY_SECONDS,
			jobs !== undefined,
		);
		if (!meetsHealthTier(health.state, input.minHealth)) {
			consider(
				candidate.id,
				candidate.label,
				candidate.tier,
				0,
				"",
				observed(candidate.label, health),
				health.state,
			);
			continue;
		}
		const prepaidInput = {
			observe: input.observePrepaid,
			now: input.now,
			publicRepository: input.publicRepository,
		};
		const early =
			onDemand && idleRunners > 0 && health.state === "unproven"
				? await prepaidVerdict(candidate, prepaidInput)
				: undefined;
		const ledgerVouches =
			early?.eligible &&
			early.lastPickupAtMs !== undefined &&
			early.lastPickupAtMs <= nowMs &&
			nowMs - early.lastPickupAtMs <= ON_DEMAND_PICKUP_MAX_AGE_MS;
		const samplingUnproven =
			onDemand &&
			input.sampleUnpickedIntegrations === true &&
			candidate.id.startsWith("integration:") &&
			candidate.basis !== "metered" &&
			health.state === "unproven" &&
			early?.eligible === true &&
			!ledgerVouches;
		let standing = observed(
			candidate.label,
			ledgerVouches
				? { ...health, state: "healthy", trafficShare: 1 }
				: samplingUnproven
					? { ...health, state: "degraded", trafficShare: 0.25 }
					: health,
		);
		const admitted = poolStanding(standing) !== "excluded";
		if (health.state !== "healthy") {
			console.log(
				`::notice title=hobo-ci-pool-health::${escapeCommand(
					JSON.stringify({
						v: 1,
						provider: candidate.provider,
						runner: candidate.label,
						runId: input.runId ?? "unknown",
						state: health.state,
						trafficShare: health.trafficShare,
						timelyPickups: health.timelyPickups,
						slowPickups: health.slowPickups,
						abandoned: health.abandoned,
						stuckWaiting: health.stuckWaiting,
						failedAtStart: health.failedAtStart,
						admitted,
					}),
				)}`,
			);
		}
		if (!admitted) {
			consider(
				candidate.id,
				candidate.label,
				candidate.tier,
				0,
				`${candidate.label} is ${health.state}`,
				standing,
				health.state,
			);
			continue;
		}
		if (idleRunners === 0) continue;
		const verdict = early ?? (await prepaidVerdict(candidate, prepaidInput));
		if (!verdict.eligible) {
			refuse(candidate, verdict.why);
			continue;
		}
		const unpicked =
			onDemand &&
			candidate.id.startsWith("integration:") &&
			load.recentPickups === 0 &&
			!(
				verdict.lastPickupAtMs !== undefined &&
				verdict.lastPickupAtMs <= nowMs &&
				nowMs - verdict.lastPickupAtMs <= ON_DEMAND_PICKUP_MAX_AGE_MS
			);
		const sampledUnpicked =
			unpicked &&
			input.sampleUnpickedIntegrations === true &&
			candidate.basis !== "metered";
		if (unpicked && !sampledUnpicked) {
			refuse(candidate, "no-recent-pickup");
			continue;
		}
		if (sampledUnpicked) {
			standing = { ...standing, health: "degraded", trafficShare: 0.25 };
			if (poolStanding(standing) === "excluded") continue;
		}
		const credit =
			verdict.minutesRemaining === undefined
				? `${candidate.provider} prepaid capacity`
				: `${verdict.minutesRemaining} prepaid minute(s) remain at ${candidate.provider}`;
		consider(
			candidate.id,
			candidate.label,
			candidate.tier,
			idleRunners,
			sampledUnpicked
				? `${candidate.label} has ${idleRunners} open slot(s) and ${credit}, with no recent pickup; sampled at 25%`
				: `${candidate.label} has ${idleRunners} idle runner(s) and ${credit}`,
			standing,
			health.state,
			candidate.concurrency !== undefined,
		);
	}
	return observations;
}

export async function divertSaturatedPrBatch(input: {
	read: QueueReader;
	repository: string;
	ownRunId: number;
	labels: RouteSettings["labels"];
	fleetLabel: string;
	localEnrolled: boolean;
	trunkLend: boolean;
	limits: RouteLimits;
	now: () => number;
	sleep: (seconds: number) => Promise<void>;
	candidates?: readonly ExternalCandidate[] | undefined;
	observePrepaid?: PrepaidObserver | undefined;
	authorizePrepaid?: ((runner: string) => Promise<boolean>) | undefined;
	publicRepository?: boolean | undefined;
	runId?: string | undefined;
	batchJobs?: number | undefined;
}): Promise<RouteDecision | undefined> {
	const absorbing = (
		observed: readonly PoolObservation<RouteTier>[],
	): PoolObservation<RouteTier>[] =>
		observed.map((pool) => {
			const batchJobs = input.batchJobs;
			if (
				batchJobs === undefined ||
				pool.freeSlots === 0 ||
				pool.freeSlots * BATCH_WAVE_LIMIT >= batchJobs
			)
				return pool;
			console.log(
				`${pool.label} cannot absorb the PR batch: ${pool.freeSlots} free slot(s) would take more than ${BATCH_WAVE_LIMIT} waves for ${batchJobs} job(s)`,
			);
			return { ...pool, freeSlots: 0 };
		});
	const mergeGroupLimits = {
		...input.limits,
		maxQueued: Number.MAX_SAFE_INTEGER,
	};
	const observeTrunk = (nowMs: number) =>
		observeQueue({
			read: input.read,
			repository: input.repository,
			ownRunId: input.ownRunId,
			labels: input.localEnrolled
				? [input.labels.trunk, input.labels.local]
				: [input.labels.trunk],
			limits: mergeGroupLimits,
			nowMs,
			slowPickupWindowSeconds: RECENT_PICKUP_SECONDS,
		});
	const trunkPool = async (): Promise<
		PoolObservation<RouteTier> | undefined
	> => {
		const trunk = input.labels.trunk;
		try {
			const trunkDecision = await chooseRunner({
				observe: observeTrunk,
				now: input.now,
				sleep: input.sleep,
				mode: "auto",
				fleetLabel: trunk,
				localLabel: input.labels.local,
				githubLabel: input.labels.github,
				localEnrolled: input.localEnrolled,
				limits: mergeGroupLimits,
				ignoreQueuedCount: true,
				slowPickupWindowSeconds: RECENT_PICKUP_SECONDS,
			});
			if (trunkDecision.tier !== "fleet" || trunkDecision.runner !== trunk)
				return undefined;
			const confirmed = await confirmMergeGroupFabricFleet({
				fleetDecision: trunkDecision,
				observe: observeTrunk,
				now: input.now,
				sleep: input.sleep,
				fleetLabel: trunk,
				githubLabel: input.labels.github,
				limits: input.limits,
				slowPickupWindowSeconds: RECENT_PICKUP_SECONDS,
			});
			if (confirmed.tier !== "fleet" || confirmed.runner !== trunk)
				return undefined;
			const runnersPage = await input
				.read(`/repos/${input.repository}/actions/runners?per_page=100`)
				.catch(() => null);
			const idle = registeredIdleSlots(
				runnersPage,
				fleetPoolRunners(runnersPage, trunk),
				true,
			);
			return {
				id: `fleet:${trunk}`,
				label: trunk,
				tier: "fleet",
				priceClass: "free",
				health: "healthy",
				freeSlots: Math.max(1, idle),
				reason: confirmed.reason,
			};
		} catch {
			return undefined;
		}
	};
	const pickupEvidence = async (label: string) => {
		const nowMs = input.now();
		const view = await observeQueue({
			read: input.read,
			repository: input.repository,
			ownRunId: input.ownRunId,
			labels: [label],
			limits: input.limits,
			nowMs,
			slowPickupWindowSeconds: RECENT_PICKUP_SECONDS,
		});
		const load = labelLoad(view.jobs, label, nowMs, RECENT_PICKUP_SECONDS);
		return takingJobs(load, input.limits)
			? describeLoad(label, load, RECENT_PICKUP_SECONDS)
			: undefined;
	};
	const fleetPools = async (): Promise<PoolObservation<RouteTier>[]> => {
		const fleet = input.labels.fleet;
		if (fleet === input.labels.trunk) return [];
		try {
			const observation = await observeHoboPoolSaturation({
				read: input.read,
				repository: input.repository,
				label: fleet,
			});
			const slotsOf = idleRunnerCount;
			const fleetIdle = slotsOf(observation.poolRunners);
			const fleetFree = observation.saturation.saturated ? 0 : fleetIdle;
			const evidence =
				observation.poolRunners === undefined &&
				!observation.saturation.saturated
					? await pickupEvidence(fleet).catch(() => undefined)
					: undefined;
			const fleetPool: PoolObservation<RouteTier> =
				evidence === undefined
					? {
							id: `fleet:${fleet}`,
							label: fleet,
							tier: "fleet",
							priceClass: "free",
							health: "unproven",
							idleOnPage: fleetIdle,
							freeSlots: fleetFree,
							reason: `${fleet} has ${fleetFree} idle runner(s) (${observation.saturation.summary})`,
						}
					: {
							id: `fleet:${fleet}`,
							label: fleet,
							tier: "fleet",
							priceClass: "free",
							health: "healthy",
							freeSlots: UNREADABLE_RUNNER_PAGE_SLOTS,
							reason: `the runner list is unreadable to the workflow token, and ${evidence} (${observation.saturation.summary})`,
						};
			return [fleetPool];
		} catch {
			return [];
		}
	};
	const externalPools = async (): Promise<PoolObservation<RouteTier>[]> => {
		const candidates = input.candidates ?? [];
		if (candidates.length === 0) return [];
		try {
			return await observeSelfHostedPools({
				read: input.read,
				repository: input.repository,
				ownRunId: input.ownRunId,
				now: input.now,
				fleetLabel: undefined,
				candidates: input.candidates ?? [],
				limits: input.limits,
				publicRepository: input.publicRepository ?? true,
				observePrepaid: input.observePrepaid,
				runId: input.runId,
				admitOnDemand: true,
				sampleUnpickedIntegrations: true,
			});
		} catch {
			return [];
		}
	};
	const trunk = input.trunkLend ? await trunkPool() : undefined;
	const observedPools: PoolObservation<RouteTier>[] = [];
	if (trunk !== undefined) observedPools.push(trunk);
	observedPools.push(...(await fleetPools()), ...(await externalPools()));
	const pools = absorbing(observedPools);
	const runKey = input.runId ?? String(input.ownRunId);
	if (choosePool(pools, drawFor(runKey)).kind === "hosted") return undefined;
	const nowMs = input.now();
	const queue = await observeQueue({
		read: input.read,
		repository: input.repository,
		ownRunId: input.ownRunId,
		labels: pools.map((pool) => pool.label),
		limits: mergeGroupLimits,
		nowMs,
		exhaustLookups: true,
		slowPickupWindowSeconds: RECENT_PICKUP_SECONDS,
	}).catch(() => undefined);
	const unclaimed =
		queue?.jobs === undefined
			? []
			: absorbing(
					observedPools.map((pool) => {
						const claimsAlreadyDeducted = (input.candidates ?? []).some(
							(candidate) =>
								candidate.id === pool.id && candidate.concurrency !== undefined,
						);
						const claimed = claimsAlreadyDeducted
							? 0
							: labelLoad(queue.jobs, pool.label, nowMs).queued;
						return {
							...pool,
							freeSlots: Math.max(0, pool.freeSlots - claimed),
							reason:
								claimed > 0
									? `${pool.reason}, ${claimed} claimed by waiting jobs`
									: pool.reason,
						};
					}),
				);
	const useUnclaimed = choosePool(unclaimed, drawFor(runKey)).kind === "pool";
	const decision = decideAmongPools(
		await authorizeObservedPools(
			useUnclaimed ? unclaimed : pools,
			input.authorizePrepaid,
		),
		runKey,
	);
	return decision === undefined
		? undefined
		: {
				...decision,
				reason: `the same-repository PR batch diverts from saturated GitHub-hosted: ${decision.reason}`,
			};
}

async function readNodeCpuPercent(
	read: QueueReader,
	repository: string,
): Promise<number | undefined> {
	const body = await read(
		`/repos/${repository}/actions/variables/${HOBO_CI_NODE_CPU_PERCENT_VARIABLE}`,
	);
	return parseNodeCpuPercent(asText(asObject(body)?.value));
}

export const MERGE_GROUP_TRUNK_IDLE_LIMITS: RouteLimits = {
	maxWaitSeconds: 45,
	maxQueued: 1,
};

export function mergeGroupTrunkHasIdleCapacity(
	load: LabelLoad,
	limits: RouteLimits = MERGE_GROUP_TRUNK_IDLE_LIMITS,
): boolean {
	return takingJobs(load, limits);
}

export function githubReader(
	apiUrl: string,
	token: string,
	fetchImpl: typeof fetch = fetch,
): QueueReader {
	const seen = new Map<string, { etag: string; body: JsonValue }>();
	return async (path) => {
		const cached = seen.get(path);
		const headers = new Headers({
			accept: "application/vnd.github+json",
			authorization: `Bearer ${token}`,
			"x-github-api-version": "2022-11-28",
		});
		if (cached) headers.set("if-none-match", cached.etag);
		const response = await fetchImpl(`${apiUrl}${path}`, {
			headers,
			signal: AbortSignal.timeout(20_000),
		});
		if (response.status === 304 && cached) return cached.body;
		if (!response.ok) throw new Error(`GitHub answered ${response.status}`);
		// SAFETY: a JSON document is a JsonValue by construction.
		const body = (await response.json()) as JsonValue;
		const etag = response.headers.get("etag");
		if (etag) seen.set(path, { etag, body });
		return body;
	};
}

/** The events whose jobs ask for the trunk label; their class is `trunk`. */
export const TRUNK_EVENTS: ReadonlySet<string> = new Set([
	"push",
	"workflow_dispatch",
	"merge_group",
	"workflow_run",
	"schedule",
]);

export type RouteSettings = Readonly<{
	pin: RunnerRouting["pin"];
	limits: RouteLimits;
	labels: RunnerRouting["labels"];
	localRunner: boolean;
	/**
	 * The label pull requests' deps-image job asks for (`box_runner`):
	 * `labels.box` when `runnerRouting.boxRunner` is on, else empty, and the
	 * job keeps the fleet label.
	 */
	boxRunner: string;
	externalPools: readonly RunnerRoutingPool[];
	trunkLend: boolean;
	mergeGroupMinPoolHealth: MergeGroupPoolHealth;
}>;

export function routeSettings(
	policy: RunnerRouting | undefined,
): RouteSettings {
	if (!policy)
		throw new Error(
			`a valid runnerRouting policy is required in ${RUNNER_ROUTING_PATH}`,
		);
	return {
		pin: policy.pin,
		limits: policy.queue,
		labels: policy.labels,
		localRunner: policy.localRunner,
		boxRunner: policy.boxRunner ? policy.labels.box : "",
		externalPools: policy.externalPools,
		trunkLend: policy.box.trunkLend === 1,
		mergeGroupMinPoolHealth: policy.mergeGroup.minPoolHealth,
	};
}

/** The label this run asks the fleet for: the trunk label for trunk events. */
export function fleetLabelFor(
	event: string,
	labels: RunnerRouting["labels"],
): string {
	return TRUNK_EVENTS.has(event) ? labels.trunk : labels.fleet;
}

/** What the caller chose for this one run, passed as arguments (never as environment). */
export type RouteArgs = Readonly<{
	route: RouteMode;
	includeOwnRun: boolean;
	attested: boolean;
}>;

/**
 * The independently enrolled supervisor checks the exact workflow bytes and
 * signed run against its durable capacity claim and Broker admission.  It
 * must cover every job in the reviewed fan-out and retain both claims until
 * all possible jobs have stopped. Queue observations are not reservations.
 * The standalone action has no such authority unless its host supplies one.
 */
export type PrBatchCapacityVerifier = (
	scope: Readonly<{
		repository: string;
		repositoryId: number;
		ownerId: number;
		runId: number;
		runAttempt: number;
		revision: string;
		workflowRef: string;
		workflowPath: string;
		workflow: string;
		runner: string;
		boxRunner: string;
		/** Latest time this routing decision can be made. */
		decisionDeadlineMs: number;
		/** Maximum acceptable wait after each job enters the provider queue. */
		maxQueueWaitSeconds: number;
	}>,
) => Promise<boolean>;

export type Agent37PoolObserver = (
	pool: RunnerRoutingPool,
) => Promise<Agent37PoolObservation>;

function prBatchScope(
	env: NodeJS.ProcessEnv,
	runner: string,
	boxRunner: string,
	decisionDeadlineMs: number,
	maxQueueWaitSeconds: number,
	workflowName: string,
): Parameters<PrBatchCapacityVerifier>[0] | undefined {
	const repository = env.GITHUB_REPOSITORY ?? "";
	const repositoryId = Number(env.GITHUB_REPOSITORY_ID);
	const ownerId = Number(env.GITHUB_REPOSITORY_OWNER_ID);
	const runId = Number(env.GITHUB_RUN_ID);
	const runAttempt = Number(env.GITHUB_RUN_ATTEMPT);
	const revision = env.GITHUB_SHA ?? "";
	const workflowRef = env.GITHUB_WORKFLOW_REF ?? "";
	const workflowPath = `.github/workflows/${workflowName}`;
	const workflow = readCheckoutFile(env, workflowPath);
	if (
		!/^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/u.test(repository) ||
		repository.split("/").some((part) => part === "." || part === "..") ||
		![repositoryId, ownerId, runId, runAttempt].every(
			(value) => Number.isSafeInteger(value) && value > 0,
		) ||
		!/^[a-f0-9]{40}$/u.test(revision) ||
		!Number.isSafeInteger(decisionDeadlineMs) ||
		decisionDeadlineMs < 1 ||
		!Number.isSafeInteger(maxQueueWaitSeconds) ||
		maxQueueWaitSeconds < 1 ||
		!workflowRef.startsWith(`${repository}/${workflowPath}@`) ||
		workflowRef.endsWith("@") ||
		!workflow ||
		workflow.length > 1_000_000
	)
		return undefined;
	return Object.freeze({
		repository,
		repositoryId,
		ownerId,
		runId,
		runAttempt,
		revision,
		workflowRef,
		workflowPath,
		workflow,
		runner,
		boxRunner,
		decisionDeadlineMs,
		maxQueueWaitSeconds,
	});
}

async function hasVerifiedBatchCapacity(
	env: NodeJS.ProcessEnv,
	runner: string,
	boxRunner: string,
	maxWaitSeconds: number,
	now: () => number,
	workflowName: string,
	verify: PrBatchCapacityVerifier | undefined,
): Promise<boolean> {
	const startedAt = now();
	const scope = prBatchScope(
		env,
		runner,
		boxRunner,
		startedAt + maxWaitSeconds * 1_000,
		maxWaitSeconds,
		workflowName,
	);
	if (!scope || !verify) return false;
	let capacityHeld = false;
	try {
		capacityHeld = await verify(scope);
	} catch {
		return false;
	}
	const checkedAt = now();
	return (
		capacityHeld &&
		Number.isSafeInteger(startedAt) &&
		startedAt > 0 &&
		Number.isSafeInteger(checkedAt) &&
		checkedAt >= startedAt &&
		checkedAt < scope.decisionDeadlineMs
	);
}

export function parseRouteArgs(argv: readonly string[]): RouteArgs {
	const values = new Map<string, string>();
	for (let index = 0; index < argv.length; index += 1) {
		const arg = argv[index] ?? "";
		const match = /^--(route|include-own-run|attested)(?:=(.*))?$/u.exec(arg);
		if (!match?.[1]) throw new Error(`unknown argument ${arg}`);
		let value = match[2];
		if (value === undefined) {
			index += 1;
			value = argv[index];
		}
		if (value === undefined) throw new Error(`${arg} needs a value`);
		values.set(match[1], value);
	}
	return {
		route: parseRouteMode(values.get("route")),
		includeOwnRun: values.get("include-own-run") === "true",
		attested: values.get("attested") === "true",
	};
}

export function routeClass(
	event: string,
	payload: JsonValue | undefined,
): RoutingSlipClassName {
	const pullRequest = asObject(asObject(payload)?.pull_request);
	if (pullRequest) {
		const repo = (side: string) =>
			asText(
				asObject(asObject(asObject(pullRequest[side])?.repo))?.full_name,
			)?.toLowerCase();
		const base = repo("base");
		return base !== undefined && repo("head") === base ? "pr" : "fork";
	}
	if (TRUNK_EVENTS.has(event)) return "trunk";
	return "fork";
}

/** The fallback `why` for a slip the reader refused. */
export const SLIP_REFUSAL_WHY = {
	malformed: "slip malformed",
	"wrong-repository": "slip names another repository",
	"label-not-allowed": "slip names a label not in runnerRouting.labels",
	expired: "slip expired",
} as const satisfies Readonly<Record<RoutingSlipRefusal, string>>;
/** The fallback `why` when the relay has written no slip. */
export const NO_ROUTING_SLIP = "no routing slip";
/** The fallbacks that mean no current slip exists, rather than one that could not be used. */
export const ABSENT_SLIP_WHYS: readonly string[] = [
	NO_ROUTING_SLIP,
	SLIP_REFUSAL_WHY.expired,
];

/** The decision a usable slip makes for this run's class. */
export function slipDecision(
	slip: ParsedRoutingSlip,
	routeClassName: RoutingSlipClassName,
): RouteDecision {
	const route = slip.classes[routeClassName];
	if (route.tier === "refused")
		throw new Error(`routing slip refused: ${route.reason}`);
	const from = `${slip.relay.nodeId}@${slip.relay.commit}`;
	return {
		tier: route.tier,
		runner: route.runner,
		reason: `relay: slip from ${from}, ${route.reason}`,
		refusedBy: route.tier === "fleet" ? "none" : "slip",
		slip: { kind: "used", reason: route.reason, from },
	};
}

export type SlipReading =
	| Readonly<{ ok: true; decision: RouteDecision }>
	| Readonly<{ ok: false; why: string; usableSlip?: true }>;

/**
 * Reads the slip once and judges it: the decision it makes, or why there is
 * none. Never throws, and takes at most the reader's three seconds.
 */
export async function askSlip(input: {
	apiUrl: string;
	repository: string;
	token: string;
	labels: RunnerRouting["labels"];
	routeClass: RoutingSlipClassName;
	nowMs: () => number;
	fetch?: typeof fetch | undefined;
}): Promise<SlipReading> {
	const read = await readRoutingSlip({
		apiUrl: input.apiUrl,
		repository: input.repository,
		token: input.token,
		fetch: input.fetch,
	});
	if (read.kind === "none") return { ok: false, why: read.why };
	const judged = judgeRoutingSlip(read.text, {
		repository: input.repository,
		nowMs: input.nowMs(),
		labels: routingLabels({ labels: input.labels }),
	});
	if (!judged.ok) return { ok: false, why: SLIP_REFUSAL_WHY[judged.why] };
	const { slip } = judged;
	const route = slip.classes[input.routeClass];
	if (route.tier === "refused")
		return { ok: false, why: route.reason, usableSlip: true };

	const label =
		input.routeClass === "trunk" ? input.labels.trunk : input.labels.fleet;
	if (
		route.tier !== "fleet" ||
		route.reason === "pinned" ||
		route.runner !== label ||
		label === input.labels.github ||
		label === input.labels.local
	)
		return {
			ok: false,
			why: "slip conflicts with committed automatic routing",
		};
	const from = `${slip.relay.nodeId}@${slip.relay.commit}`;
	return {
		ok: true,
		decision: {
			tier: route.tier,
			runner: route.runner,
			reason: `relay: slip from ${from}, ${route.reason}`,
			refusedBy: "none",
			slip: { kind: "used", reason: route.reason, from },
		},
	};
}

/** A file from the checkout, or nothing when it is not there. */
function readCheckoutFile(
	env: NodeJS.ProcessEnv,
	path: string,
): string | undefined {
	try {
		return readFileSync(
			join(env.GITHUB_WORKSPACE ?? process.cwd(), path),
			"utf8",
		);
	} catch {
		return undefined;
	}
}

function readRoutingPolicy(): string | undefined {
	try {
		return readFileSync(
			join(import.meta.dirname, "../..", RUNNER_ROUTING_PATH),
			"utf8",
		);
	} catch {
		return undefined;
	}
}

/** The event that started the run, from the file GitHub names, or nothing. */
function readEventPayload(env: NodeJS.ProcessEnv): JsonValue | undefined {
	if (!env.GITHUB_EVENT_PATH) return undefined;
	try {
		// SAFETY: a JSON document is a JsonValue by construction.
		return JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, "utf8")) as JsonValue;
	} catch {
		return undefined;
	}
}

/** Nothing seen: what a pinned tier is decided against. */
const UNREAD: LabelLoad = {
	queued: 0,
	oldestWaitSeconds: 0,
	recentPickups: 0,
	slowestRecentPickupSeconds: 0,
};

/** Read the caller repository, rather than a reusable workflow's repository.
 * This point-in-time observation covers standard-runner compute pricing only;
 * it is not a budget admission or a guarantee of later visibility. */
export async function isPublicCaller(
	env: NodeJS.ProcessEnv,
	send: typeof fetch = fetch,
	eventPayload: JsonValue | undefined = readEventPayload(env),
): Promise<boolean> {
	const repository = env.GITHUB_REPOSITORY ?? "";
	const repositoryId = Number(env.GITHUB_REPOSITORY_ID);
	const ownerId = Number(env.GITHUB_REPOSITORY_OWNER_ID);
	const token = env.GITHUB_TOKEN ?? "";
	if (
		!/^[A-Za-z0-9_.-]{1,39}\/[A-Za-z0-9_.-]{1,100}$/u.test(repository) ||
		repository.split("/").some((part) => part === "." || part === "..") ||
		![repositoryId, ownerId].every(
			(value) => Number.isSafeInteger(value) && value > 0,
		) ||
		!token ||
		token.length > 4096 ||
		/[\r\n]/u.test(token)
	)
		return false;
	try {
		const response = await send(`https://api.github.com/repos/${repository}`, {
			method: "GET",
			redirect: "error",
			headers: {
				Accept: "application/vnd.github+json",
				Authorization: `Bearer ${token}`,
				"X-GitHub-Api-Version": "2022-11-28",
			},
			signal: AbortSignal.timeout(5_000),
		});
		if (THROTTLED_STATUSES.has(response.status)) {
			await response.body?.cancel();
			return isPublicRepository(
				asObject(asObject(eventPayload)?.repository),
				repository,
				repositoryId,
				ownerId,
			);
		}
		if (response.status !== 200 || !response.body) {
			await response.body?.cancel();
			return false;
		}
		const reader = response.body.getReader();
		const chunks: Uint8Array[] = [];
		let size = 0;
		try {
			for (;;) {
				const part = await reader.read();
				if (part.done) break;
				size += part.value.byteLength;
				if (size > 65_536) return false;
				chunks.push(part.value);
			}
		} finally {
			await reader.cancel();
		}
		// SAFETY: JSON.parse produces a JsonValue, which asObject narrows.
		const repo = asObject(
			JSON.parse(Buffer.concat(chunks).toString()) as JsonValue,
		);
		return isPublicRepository(repo, undefined, repositoryId, ownerId);
	} catch {
		return false;
	}
}

export const THROTTLED_STATUSES: ReadonlySet<number> = new Set([403, 429]);

export function isPublicRepository(
	repo: ReturnType<typeof asObject>,
	fullName: string | undefined,
	repositoryId: number,
	ownerId: number,
): boolean {
	const owner = asObject(repo?.owner);
	return (
		(fullName === undefined ||
			asText(repo?.full_name)?.toLowerCase() === fullName.toLowerCase()) &&
		repo?.id === repositoryId &&
		owner?.id === ownerId &&
		repo.private === false &&
		repo.visibility === "public" &&
		repo.disabled === false &&
		repo.archived === false
	);
}

export async function main(
	argv: readonly string[],
	env: NodeJS.ProcessEnv = process.env,
	io: Readonly<{
		/** The contents of `.hobo/ci.json`; read from the checkout when left out. */
		routingConfig?: string | undefined;
		/** The event payload; read from `GITHUB_EVENT_PATH` when left out. */
		eventPayload?: JsonValue | undefined;
		/** Used for GitHub's routing-slip and public-repository reads. */
		fetch?: typeof fetch;
		now?: () => number;
		/** A trusted host may install the real durable full-run claim verifier. */
		verifyPrBatchCapacity?: PrBatchCapacityVerifier | undefined;
		observeAgent37Pool?: Agent37PoolObserver;
		observePrepaid?: PrepaidObserver | undefined;
	}> = {},
): Promise<RouteDecision> {
	const args = parseRouteArgs(argv);
	const eventPayload =
		"eventPayload" in io ? io.eventPayload : readEventPayload(env);
	const publicCaller = () => isPublicCaller(env, io.fetch, eventPayload);
	const config = "routingConfig" in io ? io.routingConfig : readRoutingPolicy();
	const settings = routeSettings(readRunnerRouting(config));
	const { labels, limits } = settings;
	const event = env.GITHUB_EVENT_NAME ?? "";
	const fleetLabel = fleetLabelFor(event, labels);
	// A dispatch's own choice wins; otherwise the committed pin.
	const requested = args.route === "auto" ? settings.pin : args.route;
	const mode = requested;
	const mergeBatch =
		event === "merge_group" &&
		workflowFile(env) === "release-hobo.yml" &&
		mode === "auto";
	const parsedConfig = parseConfig(config);
	const candidates = candidatesFrom(parsedConfig, settings.externalPools);
	const mergeGroupTrusted =
		event === "merge_group" &&
		(workflowFile(env) === "hobo-ci.yml" ||
			workflowFile(env) === "release-hobo.yml");
	const mergeGroupHoboCi = mergeGroupTrusted && mode === "auto";
	const mergeGroupFabric = mergeGroupHoboCi && !args.includeOwnRun;
	const mergeGroupPayload = mergeGroupTrusted ? eventPayload : undefined;
	if (
		mergeGroupTrusted &&
		asObject(asObject(mergeGroupPayload)?.pull_request) &&
		routeClass(event, mergeGroupPayload) !== "pr"
	)
		throw new Error(
			"merge-group fork or unknown pull-request provenance cannot use trusted routing",
		);
	if (mode === "local" && routeClass(event, eventPayload) === "fork")
		throw new Error("a local runner pin cannot admit a fork pull request");
	const publish = (decision: RouteDecision, environment: NodeJS.ProcessEnv) =>
		report(decision, environment, mergeBatch ? "" : settings.boxRunner);
	const localEnrolled = settings.localRunner;
	const now = io.now ?? Date.now;
	const authorizePrepaid = (runner: string) =>
		hasVerifiedBatchCapacity(
			env,
			runner,
			settings.boxRunner,
			limits.maxWaitSeconds,
			now,
			workflowFile(env),
			io.verifyPrBatchCapacity,
		);
	if (mergeBatch && args.includeOwnRun) {
		if (labels.github !== "ubuntu-24.04" || !(await publicCaller()))
			throw new Error(
				"merge-group batch public compute evidence is unavailable",
			);
		return publish(
			{
				tier: "github",
				runner: labels.github,
				reason:
					"the merge-group batch has no verified fleet capacity; public standard-runner compute was verified",
				refusedBy: "none",
				slip: { kind: "unasked", why: "batch" },
			},
			env,
		);
	}
	// Preserve explicit pins; a missing or malformed policy is not an auto pin.
	if (
		event === "pull_request" &&
		["hobo-ci.yml", "release-hobo.yml"].includes(workflowFile(env)) &&
		!args.includeOwnRun &&
		mode === "auto"
	) {
		const startedAt = now();
		const scope = prBatchScope(
			env,
			fleetLabel,
			settings.boxRunner,
			startedAt + limits.maxWaitSeconds * 1_000,
			limits.maxWaitSeconds,
			workflowFile(env),
		);
		let capacityHeld = false;
		if (scope && io.verifyPrBatchCapacity) {
			try {
				capacityHeld = await io.verifyPrBatchCapacity(scope);
			} catch {
				// An unavailable or stale authority cannot admit the fleet.
			}
		}
		const checkedAt = now();
		if (
			capacityHeld &&
			scope &&
			Number.isSafeInteger(startedAt) &&
			startedAt > 0 &&
			Number.isSafeInteger(checkedAt) &&
			checkedAt >= startedAt &&
			checkedAt < scope.decisionDeadlineMs
		)
			return publish(
				{
					tier: "fleet",
					runner: fleetLabel,
					reason:
						"the exact PR batch has an independently verified capacity and Broker claim",
					refusedBy: "none",
					slip: { kind: "unasked", why: "batch" },
				},
				env,
			);
		const pullRequest = asObject(asObject(eventPayload)?.pull_request);
		const baseRepository = asText(
			asObject(asObject(pullRequest?.base)?.repo)?.full_name,
		);
		const headRepository = asText(
			asObject(asObject(pullRequest?.head)?.repo)?.full_name,
		);
		const callerRepository = env.GITHUB_REPOSITORY ?? "";
		const agent37Trusted =
			callerRepository.length > 0 &&
			baseRepository?.toLowerCase() === callerRepository.toLowerCase() &&
			headRepository?.toLowerCase() === callerRepository.toLowerCase() &&
			routeClass(event, eventPayload) === "pr";
		const refuseAgent37 = (
			pool: RunnerRoutingPool,
			reason: "observer-missing" | "observer-failed",
		) => {
			console.log(
				`::warning title=hobo-ci-agent37-refusal::${escapeCommand(
					JSON.stringify({
						v: 1,
						pool: pool.labels[0] ?? "unknown",
						runId: env.GITHUB_RUN_ID ?? "unknown",
						runAttempt: env.GITHUB_RUN_ATTEMPT ?? "unknown",
						reason,
						fallback: "public",
					}),
				)}`,
			);
		};
		const fundedAgent37: PoolObservation<RouteTier>[] = [];
		for (const pool of agent37Trusted
			? settings.externalPools.filter(
					(entry) => poolProvider(parsedConfig, entry) === "agent37",
				)
			: []) {
			if (!io.observeAgent37Pool) {
				refuseAgent37(pool, "observer-missing");
				continue;
			}
			let observation: Agent37PoolObservation;
			try {
				observation = await io.observeAgent37Pool(pool);
			} catch {
				refuseAgent37(pool, "observer-failed");
				continue;
			}
			const capacity = agent37Capacity(pool, observation);
			if (!capacity || !(await authorizePrepaid(capacity.runsOn))) continue;
			fundedAgent37.push({
				id: `agent37:${capacity.runsOn}`,
				label: capacity.runsOn,
				tier: "agent37",
				priceClass: "prepaid",
				health: "healthy",
				freeSlots: capacity.freeRunners,
				reason: "independently verified capacity and Broker claim",
			});
		}
		const agent37Choice = choosePool(
			fundedAgent37,
			drawFor(env.GITHUB_RUN_ID ?? ""),
		);
		if (agent37Choice.kind === "pool") {
			const selected = agent37Choice.pool;
			return publish(
				{
					tier: "agent37",
					runner: selected.label,
					reason: `agent37 pool ${selected.label} has ${selected.freeSlots} free runner(s) and an independently verified Broker claim`,
					refusedBy: "none",
					slip: { kind: "unasked", why: "batch" },
				},
				env,
			);
		}
		let hostedFallbackReason: string | undefined;
		if (routeClass(event, eventPayload) !== "fork") {
			const token = env.GITHUB_TOKEN ?? "";
			const probeRead = token
				? githubReader(
						env.GITHUB_API_URL ?? "https://api.github.com",
						token,
						io.fetch,
					)
				: undefined;
			const repository = env.GITHUB_REPOSITORY ?? "";
			const ownRunId = Number(env.GITHUB_RUN_ID);
			const probeAtMs = now();
			try {
				if (!probeRead)
					throw new Error(
						"PR batch hosted-runner queue probe token is unavailable",
					);
				const view = await observeQueue({
					read: probeRead,
					repository,
					ownRunId,
					labels: [labels.github],
					limits: MERGE_GROUP_HOSTED_LIMITS,
					exhaustLookups: true,
					nowMs: probeAtMs,
				});
				const hostedLoad = labelLoad(view.jobs, labels.github, probeAtMs);
				const hostedIdle = prBatchHostedHasIdleCapacity(hostedLoad);
				const hostedSummary = describeLoad("GitHub-hosted", hostedLoad);
				if (!hostedIdle) {
					const hostedSaturation = `GitHub-hosted runners have no idle capacity${hostedSummary ? ` (${hostedSummary})` : ""}`;
					const batchJobs = await readBatchDemand({
						read: probeRead,
						repository,
						workflow: workflowFile(env),
						event: "pull_request",
						ownRunId,
					}).catch(() => undefined);
					const diversion = await divertSaturatedPrBatch({
						read: probeRead,
						repository,
						ownRunId,
						labels,
						fleetLabel,
						localEnrolled,
						trunkLend: settings.trunkLend,
						limits,
						now,
						sleep: (wait) => delay(wait * 1000),
						candidates,
						observePrepaid: io.observePrepaid,
						authorizePrepaid,
						publicRepository: true,
						runId: env.GITHUB_RUN_ID,
						batchJobs,
					});
					if (diversion)
						return publish(
							{
								...diversion,
								reason: `${hostedSaturation}; ${diversion.reason}`,
								slip: { kind: "unasked", why: "batch" },
							},
							env,
						);
					console.log(
						`::warning title=hobo-ci-route-fallback::${escapeCommand(`${hostedSaturation}; no verified fleet capacity was available; the same-repository PR batch stays on ${labels.github}`)}`,
					);
					hostedFallbackReason = `the full PR batch has no verified fleet capacity and Broker claim, and ${hostedSaturation}; no verified fleet capacity was available; the same-repository batch stays on ${labels.github}`;
				}
			} catch (error) {
				const detail = error instanceof Error ? error.message : "unknown error";
				console.log(
					`::warning title=hobo-ci-route-fallback::${escapeCommand(`PR batch hosted-runner queue probe failed (${detail}); falling back to ${labels.github}`)}`,
				);
				hostedFallbackReason = `the full PR batch has no verified fleet capacity and Broker claim; the hosted-runner queue probe failed (${detail}); public standard-runner compute was verified`;
			}
		}
		if (labels.github !== "ubuntu-24.04" || !(await publicCaller()))
			throw new Error(
				"PR batch hosted-runner public compute evidence is unavailable",
			);
		return publish(
			{
				tier: "github",
				runner: labels.github,
				reason:
					hostedFallbackReason ??
					"the full PR batch has no verified fleet capacity and Broker claim; public standard-runner compute was verified",
				refusedBy: hostedFallbackReason === undefined ? "none" : "queue",
				slip: { kind: "unasked", why: "batch" },
			},
			env,
		);
	}
	// Local evidence covers only its named jobs. Remaining jobs follow the
	// same fleet decision as any other run, including its pins and slip.
	if (mode !== "auto") {
		const pinnedFleetLabel =
			mergeGroupTrusted && mode === "fleet" ? labels.trunk : fleetLabel;
		const pinned = routeRunner({
			mode,
			fleetLabel: pinnedFleetLabel,
			localLabel: labels.local,
			githubLabel: labels.github,
			localEnrolled,
			limits,
			fleet: UNREAD,
			local: UNREAD,
			undecidedAhead: 0,
		});
		if (
			mergeGroupTrusted &&
			workflowFile(env) !== "hobo-ci.yml" &&
			pinned.tier === "fleet" &&
			!(await hasVerifiedBatchCapacity(
				env,
				pinned.runner,
				settings.boxRunner,
				limits.maxWaitSeconds,
				now,
				workflowFile(env),
				io.verifyPrBatchCapacity,
			))
		)
			throw new Error(
				"merge-group fleet routing requires a verified capacity and Broker claim",
			);
		return publish(
			{
				...pinned,
				reason: pinned.reason,
				slip: {
					kind: "unasked",
					why: mergeGroupTrusted && mode === "fleet" ? "merge-group" : "pinned",
				},
			},
			env,
		);
	}
	if (mergeGroupFabric) {
		const apiUrl = env.GITHUB_API_URL ?? "https://api.github.com";
		const repository = env.GITHUB_REPOSITORY ?? "";
		const token = env.GITHUB_TOKEN ?? "";
		const trunkLabel = labels.trunk;
		const githubLabel = labels.github;
		const read =
			token && repository ? githubReader(apiUrl, token, io.fetch) : undefined;
		const requireRead = (): QueueReader => {
			if (read) return read;
			throw new Error(
				token
					? "merge-group Fabric queue probe repository is unavailable"
					: "merge-group Fabric queue probe token is unavailable",
			);
		};
		const ownRunId = Number(env.GITHUB_RUN_ID);
		const mergeGroupLimits = {
			...limits,
			maxQueued: Number.MAX_SAFE_INTEGER,
		};
		const observeHosted = (nowMs: number) =>
			observeQueue({
				read: requireRead(),
				repository,
				ownRunId,
				labels: [githubLabel],
				limits: MERGE_GROUP_HOSTED_LIMITS,
				exhaustLookups: true,
				nowMs,
			});
		const observeTrunk = (nowMs: number) =>
			observeQueue({
				read: requireRead(),
				repository,
				ownRunId,
				labels: localEnrolled ? [trunkLabel, labels.local] : [trunkLabel],
				limits: mergeGroupLimits,
				nowMs,
				slowPickupWindowSeconds: RECENT_PICKUP_SECONDS,
			});
		let hostedIdle = false;
		let hostedSummary = "";
		let runnerPageIdleTrunk = false;
		let hostedProbe: MergeGroupHostedProbe = {
			idle: false,
			summary: "GitHub-hosted queue unreadable",
			trunkIdle: false,
			trunkSummary: "hobo-trunk queue unreadable",
		};
		let decision: RouteDecision;
		try {
			const probeAtMs = now();
			const hostedView = await observeHosted(probeAtMs);
			const hostedLoad = labelLoad(hostedView.jobs, githubLabel, probeAtMs);
			hostedIdle = mergeGroupHostedHasIdleCapacity(hostedLoad);
			hostedSummary = describeLoad("GitHub-hosted", hostedLoad);
			if (!hostedIdle) {
				const runnersPage = await requireRead()(
					`/repos/${repository}/actions/runners?per_page=100`,
				).catch(() => null);
				runnerPageIdleTrunk =
					idleRunnerOnPage(runnersPage, [trunkLabel]) === trunkLabel;
			}
			decision = await chooseRunner({
				observe: observeTrunk,
				now,
				sleep: (wait) => delay(wait * 1000),
				mode,
				fleetLabel: trunkLabel,
				localLabel: labels.local,
				githubLabel,
				localEnrolled,
				limits,
				ignoreQueuedCount: true,
				slowPickupWindowSeconds: RECENT_PICKUP_SECONDS,
			});
			if (decision.tier === "fleet" && decision.runner === trunkLabel)
				decision = await confirmMergeGroupFabricFleet({
					fleetDecision: decision,
					observe: observeTrunk,
					now,
					sleep: (wait) => delay(wait * 1000),
					fleetLabel: trunkLabel,
					githubLabel,
					limits,
					slowPickupWindowSeconds: RECENT_PICKUP_SECONDS,
				});
			hostedProbe = {
				idle: hostedIdle,
				summary: hostedSummary,
				trunkIdle: decision.tier === "fleet" && decision.runner === trunkLabel,
				trunkSummary: decision.reason,
				runnerPageIdleTrunk,
			};
			console.log(
				`merge-group hosted probe: ${hostedSummary}; idle=${hostedIdle}; trunk: ${decision.reason}; trunkIdle=${hostedProbe.trunkIdle}; runnerPageIdleTrunk=${runnerPageIdleTrunk}`,
			);
		} catch (error) {
			const detail = error instanceof Error ? error.message : "probe-error";
			const probeError = `merge-group Fabric queue probe is unreadable (${detail})`;
			console.log(
				`::warning title=hobo-ci-route-fallback::${escapeCommand(`${probeError}; asking every fleet pool before ${githubLabel}`)}`,
			);
			hostedProbe = { ...hostedProbe, summary: probeError };
		}
		const demand = await Promise.resolve()
			.then(() =>
				readBatchDemand({
					read: requireRead(),
					repository,
					workflow: workflowFile(env),
					event: "merge_group",
					ownRunId,
				}),
			)
			.catch(() => undefined);
		let ladder: RouteDecision | undefined;
		try {
			ladder = await selfHostedLadder({
				read: requireRead(),
				repository,
				ownRunId,
				now,
				fleetLabel: trunkLabel,
				localLabel: localEnrolled ? labels.local : undefined,
				peerPools:
					labels.fleet !== trunkLabel
						? [{ label: labels.fleet, tier: "fleet" }]
						: [],
				candidates,
				limits,
				publicRepository: true,
				observePrepaid: io.observePrepaid,
				authorizePrepaid,
				runId: env.GITHUB_RUN_ID,
				admitOnDemand: !hostedIdle,
				minHealth: settings.mergeGroupMinPoolHealth,
				batch:
					demand === undefined
						? undefined
						: { jobs: demand, idleAlternative: hostedIdle },
			});
		} catch {
			ladder = undefined;
		}
		if (ladder)
			return publish(
				{
					...ladder,
					reason: `merge-group Fabric ${ladder.reason}`,
					mergeGroupHostedProbe: hostedProbe,
					slip: { kind: "unasked", why: "merge-group" },
				},
				env,
			);
		if (githubLabel !== "ubuntu-24.04" || !(await publicCaller()))
			throw new Error(
				"merge-group Fabric found no healthy fleet capacity, and public compute evidence is unavailable",
			);
		if (demand !== undefined)
			return publish(
				{
					tier: "github",
					runner: githubLabel,
					reason: `merge-group Fabric: ${hostedIdle ? "GitHub-hosted is idle and " : ""}no fleet pool has free slots for a ${demand}-job batch; public standard-runner compute was verified`,
					refusedBy: "none",
					mergeGroupHostedProbe: hostedProbe,
					slip: { kind: "unasked", why: "merge-group" },
				},
				env,
			);
		console.log(
			`::warning title=hobo-ci-route-fallback::${escapeCommand(`merge-group Fabric found no healthy fleet capacity; falling back to ${githubLabel}`)}`,
		);
		return publish(
			{
				tier: "github",
				runner: githubLabel,
				reason:
					"merge-group Fabric found no healthy fleet capacity; public standard-runner compute was verified",
				refusedBy: "queue",
				mergeGroupHostedProbe: hostedProbe,
				slip: { kind: "unasked", why: "merge-group" },
			},
			env,
		);
	}
	const apiUrl = env.GITHUB_API_URL ?? "https://api.github.com";
	const repository = env.GITHUB_REPOSITORY ?? "";
	const token = env.GITHUB_TOKEN ?? "";
	const runClassName = routeClass(
		event,
		"eventPayload" in io ? io.eventPayload : readEventPayload(env),
	);
	const slip = await askSlip({
		apiUrl,
		repository,
		token,
		labels,
		routeClass: runClassName,
		nowMs: now,
		fetch: io.fetch,
	});
	if (slip.ok) return publish(slip.decision, env);
	const record = {
		v: ROUTE_NOTICE_VERSION,
		workflow: workflowFile(env),
		slip: slip.usableSlip ? "used" : "refused",
		why: slip.why,
		refusedBy: "slip",
	};
	console.log(
		`::notice title=hobo-ci-route::${escapeCommand(JSON.stringify(record))}`,
	);
	console.log(
		`::warning title=hobo-ci-route-fallback::${escapeCommand(`${SLIP_FALLBACK_PREFIX} (${slip.why}); using GitHub-hosted ${labels.github}`)}`,
	);
	return publish(
		{
			tier: "github",
			runner: labels.github,
			reason: `${SLIP_FALLBACK_PREFIX} (${slip.why}); GitHub-hosted needs no slip`,
			refusedBy: "slip",
			slip: { kind: "fallback", why: slip.why },
		},
		env,
	);
}

const SLIP_FALLBACK_PREFIX = "routing slip not used";

/** Why no slip was read. */
export type UnaskedWhy = "pinned" | "batch" | "merge-group";

/** The workflow file a run belongs to, from `GITHUB_WORKFLOW_REF`. */
export function workflowFile(env: NodeJS.ProcessEnv): string {
	const path = env.GITHUB_WORKFLOW_REF?.split("@")[0] ?? "";
	return path.slice(path.lastIndexOf("/") + 1) || (env.GITHUB_WORKFLOW ?? "");
}

/** A workflow command's message ends at a newline; `%` starts an escape. */
function escapeCommand(message: string): string {
	return message
		.replaceAll("%", "%25")
		.replaceAll("\r", "%0D")
		.replaceAll("\n", "%0A");
}

/** The route notice's record version: 2 carries the slip, 1 carried the hosted relay's verdict. */
export const ROUTE_NOTICE_VERSION = 2;

/**
 * The one-line record of a decision a monitor reads from the job's check run
 * (`::notice title=hobo-ci-route::{...}`): which tier and runner, what became
 * of the slip and why (the relay's reason when it decided, the fallback when
 * it did not), and what took the fleet out of the decision.
 */
export function routeAnnotation(
	decision: RouteDecision,
	workflow: string,
): string {
	const slip = decision.slip;
	const base = {
		v: ROUTE_NOTICE_VERSION,
		workflow,
		tier: decision.tier,
		runner: decision.runner,
		slip: slip?.kind ?? "unasked",
		why:
			slip?.kind === "used"
				? slip.reason
				: slip?.kind === "fallback" || slip?.kind === "unasked"
					? slip.why
					: "",
		refusedBy: decision.refusedBy ?? "none",
	};
	const probe = decision.mergeGroupHostedProbe;
	const record = probe ? { ...base, mergeGroupHostedProbe: probe } : base;
	return `::notice title=hobo-ci-route::${escapeCommand(JSON.stringify(record))}`;
}

export const MERGE_GROUP_HOSTED_RUNNER = "ubuntu-26.04";

export function mergeGroupRunsOn(
	runner: string,
	event: string | undefined,
): string {
	return event === "merge_group" && runner === DEFAULT_GITHUB_MACHINE_TYPE
		? MERGE_GROUP_HOSTED_RUNNER
		: runner;
}

function report(
	decision: RouteDecision,
	env: NodeJS.ProcessEnv,
	boxLabel: string,
): RouteDecision {
	const line = `runner: ${decision.runner} (${decision.tier}): ${decision.reason}`;
	console.log(line);
	console.log(routeAnnotation(decision, workflowFile(env)));
	const runsOn = mergeGroupRunsOn(decision.runner, env.GITHUB_EVENT_NAME);
	// The shards follow the run's class: trunk on trunk events, else the run's own.
	if (env.GITHUB_OUTPUT)
		appendFileSync(
			env.GITHUB_OUTPUT,
			`box_runner=${boxLabel}
runner=${runsOn}
tier=${decision.tier}
shard_runner=${runsOn}
docker_runner=${dockerRunner(runsOn)}
`,
		);
	if (env.GITHUB_STEP_SUMMARY)
		appendFileSync(env.GITHUB_STEP_SUMMARY, `${line}\n`);
	return decision;
}

export function ledgerObserverFromEnv(
	env: NodeJS.ProcessEnv,
	fetchImpl?: typeof fetch,
): PrepaidObserver | undefined {
	const repository = env.GITHUB_REPOSITORY ?? "";
	const token = env.GITHUB_TOKEN ?? "";
	if (!repository || !token) return undefined;
	return providerLedgerObserver({
		now: Date.now,
		readLedger: async () => {
			const read = await readRoutingSlip({
				apiUrl: env.GITHUB_API_URL ?? "https://api.github.com",
				repository,
				token,
				fetch: fetchImpl,
				ref: PROVIDER_LEDGER_REF,
			});
			return read.kind === "found" ? read.text : undefined;
		},
	});
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
	await main(process.argv.slice(2), process.env, {
		observePrepaid: ledgerObserverFromEnv(process.env),
	});
}
