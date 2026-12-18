#!/usr/bin/env node
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import {
	existsSync,
	mkdirSync,
	mkdtempSync,
	readFileSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { gunzipSync, gzipSync } from "node:zlib";
import { strandedRuns, sweptLabels, sweptRuns } from "./reroute-stranded.mts";
import {
	type divertSaturatedPrBatch,
	type ExternalCandidate,
	externalCandidates,
	labelLoad,
	MERGE_GROUP_HOSTED_LIMITS,
	mergeGroupHostedHasIdleCapacity,
	observeQueue,
	PROBE_WORKFLOW_PATH,
	PROVIDER_LEDGER_KIND,
	type PrepaidObserver,
	type ProviderLedger,
	parseProviderLedger,
	poolHealth,
	prBatchHostedHasIdleCapacity,
	providerLedgerObserver,
	ROUTED_WORKFLOW_PATHS,
	readBatchDemand,
	type SeenJob,
	seenJobs,
	type selfHostedLadder,
	trafficSample,
	UNPROVEN_POOL_TRAFFIC_SHARE,
	utcMonth,
} from "./route-runner.mts";
import {
	asNumber,
	asObject,
	asText,
	type JsonValue,
	type MergeGroupPoolHealth,
	parseJson,
	RUNNER_ROUTING_PATH,
	readRunnerRouting,
} from "./runner-routing.mts";

const asList = (value: JsonValue | undefined): readonly JsonValue[] =>
	Array.isArray(value) ? value : [];

export const RECORDING_KIND = "hobo-routing-recording";
export const SWEEP_TRIGGER_WORKFLOW = ".github/workflows/hobo-ci.yml";

export function sweepTicks(recording: Recording): number[] {
	const fromMs = ms(recording.from);
	const toMs = ms(recording.to);
	const instants = recording.runs
		.filter((run) => run.path === SWEEP_TRIGGER_WORKFLOW)
		.flatMap((run) =>
			run.attempts.flatMap((attempt) => [
				ms(attempt.startedAt),
				attemptFinishedAtMs(attempt),
			]),
		)
		.filter((at) => Number.isFinite(at) && at >= fromMs && at <= toMs);
	return [...new Set(instants)].sort((left, right) => left - right);
}

export type RecordedJob = Readonly<{
	id: number;
	name: string;
	labels: readonly string[];
	createdAt: string;
	startedAt: string | null;
	completedAt: string | null;
	conclusion: string | null;
	runnerName: string | null;
}>;

export type RecordedAttempt = Readonly<{
	attempt: number;
	startedAt: string;
	jobs: readonly RecordedJob[];
}>;

export type RecordedRun = Readonly<{
	id: number;
	path: string;
	event: string;
	createdAt: string;
	headSha: string;
	attempts: readonly RecordedAttempt[];
}>;

export type RecordedNotice = Readonly<{
	tier: string;
	runner: string;
	slip: string;
	why: string;
	refusedBy: string;
}>;

export type RecordedDecision = Readonly<{
	runId: number;
	attempt: number;
	workflow: string;
	decidedAt: string;
	notice: RecordedNotice;
}>;

export type Recording = Readonly<{
	v: 1;
	kind: typeof RECORDING_KIND;
	repository: string;
	from: string;
	to: string;
	capturedAt: string;
	configCommit: string;
	config: string;
	runs: readonly RecordedRun[];
	decisions: readonly RecordedDecision[];
}>;

const ms = (iso: string | null | undefined) =>
	iso ? Date.parse(iso) : Number.NaN;
const iso = (at: number) => new Date(at).toISOString();

function attemptAt(
	run: RecordedRun,
	atMs: number,
): RecordedAttempt | undefined {
	return [...run.attempts]
		.filter((attempt) => ms(attempt.startedAt) <= atMs)
		.sort((left, right) => right.attempt - left.attempt)[0];
}

function attemptFinishedAtMs(attempt: RecordedAttempt): number {
	if (attempt.jobs.length === 0) return Number.POSITIVE_INFINITY;
	return attempt.jobs.reduce(
		(latest, job) =>
			job.completedAt === null
				? Number.POSITIVE_INFINITY
				: Math.max(latest, ms(job.completedAt)),
		ms(attempt.startedAt),
	);
}

function projectJob(
	runId: number,
	job: RecordedJob,
	atMs: number,
): JsonValue | undefined {
	if (ms(job.createdAt) > atMs) return undefined;
	const started = job.startedAt !== null && ms(job.startedAt) <= atMs;
	const completed = job.completedAt !== null && ms(job.completedAt) <= atMs;
	const tookRunner = job.runnerName !== null && started;
	const base = {
		id: job.id,
		run_id: runId,
		name: job.name,
		labels: [...job.labels],
		created_at: job.createdAt,
	};
	if (completed)
		return tookRunner
			? {
					...base,
					status: "completed",
					conclusion: job.conclusion,
					runner_name: job.runnerName,
					started_at: job.startedAt,
					completed_at: job.completedAt,
				}
			: {
					...base,
					status: "completed",
					conclusion: job.conclusion,
					runner_name: null,
					completed_at: job.completedAt,
				};
	if (tookRunner)
		return {
			...base,
			status: "in_progress",
			runner_name: job.runnerName,
			started_at: job.startedAt,
		};
	return { ...base, status: "queued", runner_name: null };
}

function projectRun(run: RecordedRun, atMs: number): JsonValue {
	const attempt = attemptAt(run, atMs);
	const finishedAt =
		attempt === undefined
			? Number.POSITIVE_INFINITY
			: attemptFinishedAtMs(attempt);
	const finished = finishedAt <= atMs;
	const states = (attempt?.jobs ?? []).flatMap((job) => {
		const projected = asObject(projectJob(run.id, job, atMs));
		return projected ? [asText(projected.status)] : [];
	});
	const waiting = states.includes("queued") && !states.includes("in_progress");
	return {
		id: run.id,
		path: run.path,
		event: run.event,
		head_sha: run.headSha,
		created_at: run.createdAt,
		updated_at: iso(finished ? finishedAt : atMs),
		run_attempt: attempt?.attempt ?? 1,
		status: finished ? "completed" : waiting ? "queued" : "in_progress",
	};
}

export function projectedReader(
	recording: Recording,
	atMs: number,
): (path: string) => Promise<JsonValue> {
	const prefix = `/repos/${recording.repository}`;
	const visible = recording.runs
		.filter((run) => ms(run.createdAt) <= atMs)
		.sort((left, right) => right.id - left.id);
	const byId = new Map(recording.runs.map((run) => [run.id, run]));
	return async (path) => {
		const local = path.startsWith(prefix) ? path.slice(prefix.length) : path;
		if (local.startsWith("/actions/runners"))
			return { message: "Resource not accessible by integration" };
		if (local.startsWith("/actions/variables/"))
			return { message: "Not Found" };
		const probeRuns = local.match(/^\/actions\/workflows\/([^/]+)\/runs\?/u);
		if (probeRuns) {
			const query = new URLSearchParams(local.split("?")[1]);
			const status = query.get("status");
			const event = query.get("event");
			const runs = visible
				.filter((run) => run.path.endsWith(`/${probeRuns[1]}`))
				.filter((run) => event === null || run.event === event)
				.map((run) => projectRun(run, atMs))
				.filter(
					(run) => status === null || asText(asObject(run)?.status) === status,
				)
				.slice(0, Number(query.get("per_page") ?? 30));
			return { workflow_runs: runs };
		}
		const jobs = local.match(/^\/actions\/runs\/(\d+)\/jobs\?/u);
		if (jobs) {
			const run = byId.get(Number(jobs[1]));
			const attempt = run && attemptAt(run, atMs);
			if (!run || !attempt) return { jobs: [] };
			return {
				jobs: attempt.jobs.flatMap(
					(job) => projectJob(run.id, job, atMs) ?? [],
				),
			};
		}
		const single = local.match(/^\/actions\/runs\/(\d+)$/u);
		if (single) {
			const run = byId.get(Number(single[1]));
			return run ? projectRun(run, atMs) : { message: "Not Found" };
		}
		if (local.startsWith("/actions/runs?")) {
			const query = new URLSearchParams(local.split("?")[1]);
			const status = query.get("status");
			const projected = visible
				.map((run) => projectRun(run, atMs))
				.filter(
					(run) => status === null || asText(asObject(run)?.status) === status,
				);
			return {
				workflow_runs: projected.slice(0, Number(query.get("per_page") ?? 30)),
			};
		}
		throw new Error(`the recording cannot answer ${path}`);
	};
}

export function seenJobsAt(recording: Recording, atMs: number): SeenJob[] {
	return recording.runs.flatMap((run) => {
		const attempt = attemptAt(run, atMs);
		if (!attempt) return [];
		return seenJobs({
			jobs: attempt.jobs.flatMap((job) => projectJob(run.id, job, atMs) ?? []),
		});
	});
}

export type LabelTruth = Readonly<{
	label: string;
	jobs: number;
	pickedUp: number;
	timelyPickups: number;
	neverStarted: number;
	waitedMinutes: number;
}>;

export function labelTruth(
	recording: Recording,
	label: string,
	maxWaitSeconds: number,
): LabelTruth {
	const jobs = recording.runs.flatMap((run) =>
		run.attempts.flatMap((attempt) =>
			attempt.jobs.filter(
				(job) =>
					job.labels.length === 1 &&
					job.labels[0]?.toLowerCase() === label &&
					job.conclusion !== "skipped" &&
					ms(job.createdAt) >= ms(recording.from),
			),
		),
	);
	const toMs = ms(recording.to);
	const waitEnd = (job: RecordedJob) =>
		job.startedAt !== null && job.runnerName !== null
			? ms(job.startedAt)
			: Math.min(job.completedAt === null ? toMs : ms(job.completedAt), toMs);
	const pickedUp = jobs.filter(
		(job) => job.startedAt !== null && job.runnerName !== null,
	);
	return {
		label,
		jobs: jobs.length,
		pickedUp: pickedUp.length,
		timelyPickups: pickedUp.filter(
			(job) => (ms(job.startedAt) - ms(job.createdAt)) / 1000 < maxWaitSeconds,
		).length,
		neverStarted: jobs.length - pickedUp.length,
		waitedMinutes: Math.round(
			jobs.reduce(
				(sum, job) => sum + Math.max(0, waitEnd(job) - ms(job.createdAt)),
				0,
			) / 60_000,
		),
	};
}

type Ladder = typeof selfHostedLadder;
type Divert = typeof divertSaturatedPrBatch;

export type DecisionReplay = Readonly<{
	runId: number;
	workflow: string;
	decidedAt: string;
	recorded: string;
	baseline: string | undefined;
	candidate: string;
	healthNotices: readonly string[];
}>;

const PRODUCTION_PREPAID = async (candidate: ExternalCandidate) => {
	if (candidate.basis === "metered")
		throw new Error("no provider ledger observer in the route job");
	return undefined;
};

type Engines = Readonly<{
	candidate: Ladder;
	baseline?: Ladder | undefined;
	divert?: Divert | undefined;
	baselineDivert?: Divert | undefined;
	ledger?: ProviderLedger | undefined;
	mergeGroupMinHealth?: MergeGroupPoolHealth | undefined;
}>;

function lastPickupAtMs(
	recording: Recording,
	label: string,
	atMs: number,
): number | undefined {
	let last: number | undefined;
	for (const run of recording.runs)
		for (const attempt of run.attempts)
			for (const job of attempt.jobs) {
				const started = ms(job.startedAt);
				if (
					job.runnerName !== null &&
					job.labels.length === 1 &&
					job.labels[0] === label &&
					started <= atMs &&
					(last === undefined || started > last)
				)
					last = started;
			}
	return last;
}

export function recordedLedgerObserver(
	recording: Recording,
	ledger: ProviderLedger,
	atMs: number,
): PrepaidObserver {
	const labels = Object.fromEntries(
		Object.entries(ledger.labels).map(([label, entry]) => {
			const pickup = lastPickupAtMs(recording, label, atMs);
			return [
				label,
				pickup === undefined
					? { minutes: entry.minutes }
					: { minutes: entry.minutes, lastPickupAtMs: pickup },
			];
		}),
	);
	const text = JSON.stringify({
		v: 1,
		kind: PROVIDER_LEDGER_KIND,
		month: utcMonth(atMs),
		observedAtMs: atMs,
		labels,
	});
	return providerLedgerObserver({
		readLedger: async () => text,
		now: () => atMs,
	});
}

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

export function ladderDecisions(recording: Recording): RecordedDecision[] {
	const external = new Set(
		externalCandidatesOf(recording).map((candidate) => candidate.label),
	);
	return recording.decisions.filter((decision) =>
		external.has(decision.notice.runner.toLowerCase()),
	);
}

function externalCandidatesOf(recording: Recording): ExternalCandidate[] {
	const routing = readRunnerRouting(recording.config);
	return externalCandidates(recording.config, routing?.externalPools ?? []);
}

function limitsOf(recording: Recording) {
	const queue = asObject(
		asObject(asObject(parseJson(recording.config))?.runnerRouting)?.queue,
	);
	return {
		maxWaitSeconds: asNumber(queue?.maxWaitSeconds) ?? 120,
		maxQueued: asNumber(queue?.maxQueued) ?? 4,
	};
}

export async function replayDecisions(
	recording: Recording,
	engines: Readonly<{ candidate: Ladder; baseline?: Ladder | undefined }>,
): Promise<DecisionReplay[]> {
	const candidates = externalCandidatesOf(recording);
	const limits = limitsOf(recording);
	const replays: DecisionReplay[] = [];
	for (const decision of ladderDecisions(recording)) {
		const atMs = ms(decision.decidedAt);
		const input = {
			read: projectedReader(recording, atMs),
			repository: recording.repository,
			ownRunId: decision.runId,
			now: () => atMs,
			fleetLabel: undefined,
			candidates,
			limits,
			publicRepository: true,
			observePrepaid: PRODUCTION_PREPAID,
			runId: String(decision.runId),
			admitOnDemand: true,
		};
		const candidate = await quietly(() => engines.candidate(input));
		const baseline = engines.baseline
			? (
					await quietly(
						() => engines.baseline?.(input) ?? Promise.resolve(undefined),
					)
				).value
			: undefined;
		replays.push({
			runId: decision.runId,
			workflow: decision.workflow,
			decidedAt: decision.decidedAt,
			recorded: decision.notice.runner,
			baseline: engines.baseline
				? (baseline?.runner ?? "github-hosted")
				: undefined,
			candidate: candidate.value?.runner ?? "github-hosted",
			healthNotices: candidate.lines.filter((line) =>
				line.startsWith("::notice title=hobo-ci-pool-health::"),
			),
		});
	}
	return replays;
}

export type MergeGroupReplay = Readonly<{
	runId: number;
	workflow: string;
	decidedAt: string;
	hostedIdle: boolean;
	batchJobs: number | undefined;
	recorded: string;
	recordedJobs: number;
	recordedJobsPastLimit: number;
	recordedWaitMinutes: number;
	baseline: string | undefined;
	candidate: string;
}>;

export function mergeGroupDecisions(recording: Recording): RecordedDecision[] {
	return recording.decisions.filter(
		(decision) => decision.notice.why === "merge-group",
	);
}

function routedJobsOf(
	recording: Recording,
	decision: RecordedDecision,
): readonly RecordedJob[] {
	const run = recording.runs.find((entry) => entry.id === decision.runId);
	const attempt = run?.attempts.find(
		(entry) => entry.attempt === decision.attempt,
	);
	const label = decision.notice.runner.toLowerCase();
	return (attempt?.jobs ?? []).filter(
		(job) =>
			job.labels.length === 1 &&
			job.labels[0]?.toLowerCase() === label &&
			job.conclusion !== "skipped" &&
			ms(job.createdAt) >= ms(decision.decidedAt),
	);
}

export async function replayMergeGroupDecisions(
	recording: Recording,
	engines: Engines,
): Promise<MergeGroupReplay[]> {
	const candidates = externalCandidatesOf(recording);
	const limits = limitsOf(recording);
	const labels = readRunnerRouting(recording.config)?.labels;
	const github = labels?.github ?? "ubuntu-24.04";
	const trunk = labels?.trunk ?? "hobo-trunk";
	const fleet = labels?.fleet ?? "hobo";
	const toMs = ms(recording.to);
	const replays: MergeGroupReplay[] = [];
	for (const decision of mergeGroupDecisions(recording)) {
		const atMs = ms(decision.decidedAt);
		const read = projectedReader(recording, atMs);
		const hostedView = await observeQueue({
			read,
			repository: recording.repository,
			ownRunId: decision.runId,
			labels: [github],
			limits: MERGE_GROUP_HOSTED_LIMITS,
			exhaustLookups: true,
			nowMs: atMs,
		});
		const hostedIdle = mergeGroupHostedHasIdleCapacity(
			labelLoad(hostedView.jobs, github, atMs),
		);
		const batchJobs = await readBatchDemand({
			read,
			repository: recording.repository,
			workflow: decision.workflow,
			event: "merge_group",
			ownRunId: decision.runId,
		});
		const input = {
			read,
			repository: recording.repository,
			ownRunId: decision.runId,
			now: () => atMs,
			fleetLabel: trunk,
			peerPools:
				fleet === trunk ? [] : [{ label: fleet, tier: "fleet" as const }],
			candidates,
			limits,
			publicRepository: true,
			observePrepaid: engines.ledger
				? recordedLedgerObserver(recording, engines.ledger, atMs)
				: PRODUCTION_PREPAID,
			runId: String(decision.runId),
			admitOnDemand: !hostedIdle,
			minHealth: engines.mergeGroupMinHealth,
			batch:
				batchJobs === undefined
					? undefined
					: { jobs: batchJobs, idleAlternative: hostedIdle },
		};
		const candidate = await quietly(() => engines.candidate(input));
		const baseline = engines.baseline
			? (
					await quietly(
						() => engines.baseline?.(input) ?? Promise.resolve(undefined),
					)
				).value
			: undefined;
		const routed = routedJobsOf(recording, decision);
		const waitedSeconds = routed.map(
			(job) =>
				(Math.min(
					job.startedAt !== null && job.runnerName !== null
						? ms(job.startedAt)
						: job.completedAt === null
							? toMs
							: ms(job.completedAt),
					toMs,
				) -
					ms(job.createdAt)) /
				1000,
		);
		replays.push({
			runId: decision.runId,
			workflow: decision.workflow,
			decidedAt: decision.decidedAt,
			hostedIdle,
			batchJobs,
			recorded: decision.notice.runner,
			recordedJobs: routed.length,
			recordedJobsPastLimit: waitedSeconds.filter(
				(wait) => wait >= limits.maxWaitSeconds,
			).length,
			recordedWaitMinutes: Math.round(
				waitedSeconds.reduce((sum, wait) => sum + Math.max(0, wait), 0) / 60,
			),
			baseline: engines.baseline ? (baseline?.runner ?? github) : undefined,
			candidate: candidate.value?.runner ?? github,
		});
	}
	return replays;
}

export type PrBatchReplay = Readonly<{
	runId: number;
	decidedAt: string;
	recorded: string;
	recordedJobsPastLimit: number;
	recordedWaitMinutes: number;
	baseline: string | undefined;
	candidate: string;
}>;

export async function replayPrBatchDivert(
	recording: Recording,
	engines: Readonly<{ divert: Divert; baselineDivert?: Divert | undefined }>,
): Promise<PrBatchReplay[]> {
	const candidates = externalCandidatesOf(recording);
	const limits = limitsOf(recording);
	const routing = readRunnerRouting(recording.config);
	const labels = routing?.labels ?? {
		fleet: "hobo",
		trunk: "hobo-trunk",
		local: "hobo-local-host",
		github: "ubuntu-24.04",
		box: "hobo-box",
	};
	const toMs = ms(recording.to);
	const replays: PrBatchReplay[] = [];
	for (const decision of recording.decisions.filter(
		(entry) => entry.notice.why === "batch",
	)) {
		const atMs = ms(decision.decidedAt);
		const read = projectedReader(recording, atMs);
		const hosted = await observeQueue({
			read,
			repository: recording.repository,
			ownRunId: decision.runId,
			labels: [labels.github],
			limits: MERGE_GROUP_HOSTED_LIMITS,
			exhaustLookups: true,
			nowMs: atMs,
		});
		if (
			prBatchHostedHasIdleCapacity(labelLoad(hosted.jobs, labels.github, atMs))
		)
			continue;
		const input = {
			read,
			repository: recording.repository,
			ownRunId: decision.runId,
			labels,
			fleetLabel: labels.fleet,
			localEnrolled: false,
			trunkLend: routing?.box.trunkLend === 1,
			limits,
			now: () => atMs,
			sleep: async () => {},
			candidates,
			observePrepaid: PRODUCTION_PREPAID,
			publicRepository: true,
			runId: String(decision.runId),
		};
		const candidate = await quietly(() => engines.divert(input));
		const baseline = engines.baselineDivert
			? (
					await quietly(
						() => engines.baselineDivert?.(input) ?? Promise.resolve(undefined),
					)
				).value
			: undefined;
		const routed = routedJobsOf(recording, decision);
		const waits = routed.map(
			(job) =>
				(Math.min(
					job.startedAt !== null && job.runnerName !== null
						? ms(job.startedAt)
						: job.completedAt === null
							? toMs
							: ms(job.completedAt),
					toMs,
				) -
					ms(job.createdAt)) /
				1000,
		);
		replays.push({
			runId: decision.runId,
			decidedAt: decision.decidedAt,
			recorded: decision.notice.runner,
			recordedJobsPastLimit: waits.filter(
				(wait) => wait >= limits.maxWaitSeconds,
			).length,
			recordedWaitMinutes: Math.round(
				waits.reduce((sum, wait) => sum + Math.max(0, wait), 0) / 60,
			),
			baseline: engines.baselineDivert
				? (baseline?.runner ?? labels.github)
				: undefined,
			candidate: candidate.value?.runner ?? labels.github,
		});
	}
	return replays;
}

export type SweepDetection = Readonly<{
	runId: number;
	label: string;
	queuedAt: string;
	detectedAt: string | undefined;
	detectionMinutes: number | undefined;
	actualWaitMinutes: number;
}>;

export function replaySweep(recording: Recording): SweepDetection[] {
	const labels = sweptLabels(recording.config);
	const fromMs = ms(recording.from);
	const toMs = ms(recording.to);
	const firstFlag = new Map<string, number>();
	for (const tick of sweepTicks(recording)) {
		const runs = recording.runs.filter((run) => ms(run.createdAt) <= tick);
		const swept = sweptRuns({
			workflow_runs: runs.map((run) => projectRun(run, tick)),
		});
		const jobsByRun = new Map(
			swept.map((run) => [
				run.id,
				seenJobs({
					jobs: (() => {
						const recorded = recording.runs.find(
							(entry) => entry.id === run.id,
						);
						const attempt = recorded && attemptAt(recorded, tick);
						return attempt
							? attempt.jobs.flatMap(
									(job) => projectJob(run.id, job, tick) ?? [],
								)
							: [];
					})(),
				}),
			]),
		);
		const probeJobs = seenJobsAt(
			{
				...recording,
				runs: recording.runs.filter((run) => run.path === PROBE_WORKFLOW_PATH),
			},
			tick,
		);
		for (const stranded of strandedRuns({
			runs: swept,
			jobsByRun,
			probeJobs,
			labels,
			nowMs: tick,
		})) {
			const key = `${stranded.run.id}:${stranded.label}`;
			if (!firstFlag.has(key)) firstFlag.set(key, tick);
		}
	}
	const detections: SweepDetection[] = [];
	for (const run of recording.runs) {
		if (!ROUTED_WORKFLOW_PATHS.has(run.path)) continue;
		for (const attempt of run.attempts)
			for (const label of labels) {
				const waiting = attempt.jobs.filter(
					(job) =>
						job.labels.length === 1 &&
						job.labels[0]?.toLowerCase() === label &&
						ms(job.createdAt) >= fromMs,
				);
				if (waiting.length === 0) continue;
				const queuedAtMs = Math.min(...waiting.map((job) => ms(job.createdAt)));
				const endMs = Math.max(
					...waiting.map((job) =>
						job.startedAt !== null && job.runnerName !== null
							? ms(job.startedAt)
							: Math.min(
									job.completedAt === null ? toMs : ms(job.completedAt),
									toMs,
								),
					),
				);
				const actualWaitMinutes = (endMs - queuedAtMs) / 60_000;
				const flagged = firstFlag.get(`${run.id}:${label}`);
				const detected =
					flagged !== undefined && flagged >= queuedAtMs ? flagged : undefined;
				if (actualWaitMinutes < 10 && detected === undefined) continue;
				detections.push({
					runId: run.id,
					label,
					queuedAt: iso(queuedAtMs),
					detectedAt: detected === undefined ? undefined : iso(detected),
					detectionMinutes:
						detected === undefined
							? undefined
							: Math.round((detected - queuedAtMs) / 6_000) / 10,
					actualWaitMinutes: Math.round(actualWaitMinutes * 10) / 10,
				});
			}
	}
	return detections.sort((left, right) =>
		left.queuedAt.localeCompare(right.queuedAt),
	);
}

export type ShareMeasurement = Readonly<{
	state: string;
	targetShare: number;
	observedShare: number;
	samples: number;
}>;

export function measureTrafficShares(
	samples = 10_000,
	firstRunId = 46_700_000_000,
): ShareMeasurement[] {
	const nowMs = Date.parse("2026-12-01T21:00:00Z");
	const label = "hobo-arc";
	const maxWaitSeconds = 120;
	const job = (wait: number, ago: number): SeenJob => ({
		runId: 1,
		labels: [label],
		createdAtMs: nowMs - (ago + wait) * 1000,
		startedAtMs: nowMs - ago * 1000,
	});
	const histories = {
		healthy: [job(5, 60), job(5, 600), job(5, 1200)],
		"degraded 3 of 4 timely": [
			job(5, 60),
			job(5, 300),
			job(5, 600),
			job(400, 900),
		],
		"degraded 1 of 4 timely": [
			job(5, 60),
			job(400, 300),
			job(400, 600),
			job(400, 900),
		],
		unproven: [],
		"down (job stuck past the limit)": [
			job(5, 60),
			{ runId: 2, labels: [label], createdAtMs: nowMs - 3 * 60 * 60 * 1000 },
		],
	} satisfies Record<string, readonly SeenJob[]>;
	return Object.entries(histories).map(([state, jobs]) => {
		const health = poolHealth(jobs, label, nowMs, maxWaitSeconds);
		let admitted = 0;
		for (let run = 0; run < samples; run += 1)
			if (trafficSample(String(firstRunId + run), label) < health.trafficShare)
				admitted += 1;
		return {
			state,
			targetShare: health.trafficShare,
			observedShare: admitted / samples,
			samples,
		};
	});
}

export function withModeledProbe(
	recording: Recording,
	label: string,
	mirrorLabel: string,
): Recording {
	const runs = recording.runs.map((run) => {
		if (run.path !== PROBE_WORKFLOW_PATH) return run;
		return {
			...run,
			attempts: run.attempts.map((attempt) => {
				const mirror = attempt.jobs.find(
					(job) => job.name === `${mirrorLabel} picks a job up`,
				);
				if (
					!mirror ||
					attempt.jobs.some((job) => job.name === `${label} picks a job up`)
				)
					return attempt;
				return {
					...attempt,
					jobs: [
						...attempt.jobs,
						{
							...mirror,
							id: -mirror.id,
							name: `${label} picks a job up`,
							labels: [label],
						},
					],
				};
			}),
		};
	});
	return { ...recording, runs };
}

export type ReplayReport = Readonly<{
	recording: Readonly<{
		from: string;
		to: string;
		runs: number;
		decisions: number;
		configCommit: string;
	}>;
	groundTruth: readonly LabelTruth[];
	decisions: Readonly<{
		ladderDecisions: number;
		recordedToDeadPool: number;
		baselineAgreement: number | undefined;
		baselineToDeadPool: number | undefined;
		candidateToDeadPool: number;
		replays: readonly DecisionReplay[];
	}>;
	modeledProbes: Readonly<{
		labels: readonly string[];
		mirroring: string | undefined;
		candidateToDeadPool: number | undefined;
		replays: readonly DecisionReplay[];
	}>;
	mergeGroup: Readonly<{
		decisions: number;
		recordedToFleet: number;
		recordedJobsPastLimit: number;
		recordedWaitMinutes: number;
		baselineAgreement: number | undefined;
		candidateToFleet: number;
		candidateToHosted: number;
		hostedTruth: LabelTruth;
		replays: readonly MergeGroupReplay[];
	}>;
	prBatch: Readonly<{
		saturatedDecisions: number;
		recorded: Readonly<Record<string, number>>;
		recordedJobsPastLimit: number;
		recordedWaitMinutes: number;
		baseline: Readonly<Record<string, number>> | undefined;
		candidate: Readonly<Record<string, number>>;
		replays: readonly PrBatchReplay[];
	}>;
	sweep: Readonly<{
		triggers: number;
		longestTriggerGapMinutes: number;
		strandedRuns: number;
		detected: number;
		maxDetectionMinutes: number | undefined;
		strandedMinutesRecorded: number;
		strandedMinutesWithSweep: number;
		flaggedOnLivePools: number;
		detections: readonly SweepDetection[];
		livePoolFlags: readonly SweepDetection[];
	}>;
	trafficShares: readonly ShareMeasurement[];
	unprovenShare: number;
}>;

export async function replay(
	recording: Recording,
	engines: Engines,
): Promise<ReplayReport> {
	const limits = limitsOf(recording);
	const truth = externalCandidatesOf(recording).map((candidate) =>
		labelTruth(recording, candidate.label, limits.maxWaitSeconds),
	);
	const dead = new Set(
		truth
			.filter((entry) => entry.jobs > 0 && entry.timelyPickups === 0)
			.map((entry) => entry.label),
	);
	const replays = await replayDecisions(recording, engines);
	const toDead = (pick: (replay: DecisionReplay) => string | undefined) =>
		replays.filter((entry) => dead.has(pick(entry)?.toLowerCase() ?? ""))
			.length;
	const probed = new Set(
		recording.runs
			.filter((run) => run.path === PROBE_WORKFLOW_PATH)
			.flatMap((run) =>
				run.attempts.flatMap((attempt) =>
					attempt.jobs.flatMap((job) =>
						job.labels.length === 1 ? [job.labels[0]?.toLowerCase() ?? ""] : [],
					),
				),
			),
	);
	const mirroring = [...dead].find((label) => probed.has(label));
	const unprobedDead = [...dead].filter((label) => !probed.has(label));
	const modeled =
		mirroring === undefined || unprobedDead.length === 0
			? []
			: await replayDecisions(
					unprobedDead.reduce(
						(scenario, label) => withModeledProbe(scenario, label, mirroring),
						recording,
					),
					{ candidate: engines.candidate },
				);
	const mergeGroup = await replayMergeGroupDecisions(recording, engines);
	const prBatch = engines.divert
		? await replayPrBatchDivert(recording, {
				divert: engines.divert,
				baselineDivert: engines.baselineDivert,
			})
		: [];
	const countBy = (pick: (entry: PrBatchReplay) => string | undefined) =>
		Object.fromEntries(
			[...new Set(prBatch.map(pick))].flatMap((runner) =>
				runner === undefined
					? []
					: [
							[
								runner,
								prBatch.filter((entry) => pick(entry) === runner).length,
							],
						],
			),
		);
	const github =
		readRunnerRouting(recording.config)?.labels.github ?? "ubuntu-24.04";
	const detections = replaySweep(recording);
	const stranded = detections.filter((entry) => dead.has(entry.label));
	const livePoolFlags = detections.filter(
		(entry) => !dead.has(entry.label) && entry.detectedAt !== undefined,
	);
	const detectedMinutes = stranded.flatMap((entry) =>
		entry.detectionMinutes === undefined ? [] : [entry.detectionMinutes],
	);
	return {
		recording: {
			from: recording.from,
			to: recording.to,
			runs: recording.runs.length,
			decisions: recording.decisions.length,
			configCommit: recording.configCommit,
		},
		groundTruth: truth,
		decisions: {
			ladderDecisions: replays.length,
			recordedToDeadPool: toDead((entry) => entry.recorded),
			baselineAgreement: engines.baseline
				? replays.filter((entry) => entry.baseline === entry.recorded).length
				: undefined,
			baselineToDeadPool: engines.baseline
				? toDead((entry) => entry.baseline)
				: undefined,
			candidateToDeadPool: toDead((entry) => entry.candidate),
			replays,
		},
		modeledProbes: {
			labels: unprobedDead,
			mirroring,
			candidateToDeadPool:
				modeled.length === 0
					? undefined
					: modeled.filter((entry) => dead.has(entry.candidate.toLowerCase()))
							.length,
			replays: modeled,
		},
		mergeGroup: {
			decisions: mergeGroup.length,
			recordedToFleet: mergeGroup.filter((entry) => entry.recorded !== github)
				.length,
			recordedJobsPastLimit: mergeGroup.reduce(
				(sum, entry) => sum + entry.recordedJobsPastLimit,
				0,
			),
			recordedWaitMinutes: mergeGroup.reduce(
				(sum, entry) => sum + entry.recordedWaitMinutes,
				0,
			),
			baselineAgreement: engines.baseline
				? mergeGroup.filter((entry) => entry.baseline === entry.recorded).length
				: undefined,
			candidateToFleet: mergeGroup.filter((entry) => entry.candidate !== github)
				.length,
			candidateToHosted: mergeGroup.filter(
				(entry) => entry.candidate === github,
			).length,
			hostedTruth: labelTruth(recording, github, limits.maxWaitSeconds),
			replays: mergeGroup,
		},
		prBatch: {
			saturatedDecisions: prBatch.length,
			recorded: countBy((entry) => entry.recorded),
			recordedJobsPastLimit: prBatch.reduce(
				(sum, entry) => sum + entry.recordedJobsPastLimit,
				0,
			),
			recordedWaitMinutes: prBatch.reduce(
				(sum, entry) => sum + entry.recordedWaitMinutes,
				0,
			),
			baseline: engines.baselineDivert
				? countBy((entry) => entry.baseline)
				: undefined,
			candidate: countBy((entry) => entry.candidate),
			replays: prBatch,
		},
		sweep: {
			triggers: sweepTicks(recording).length,
			longestTriggerGapMinutes: Math.round(
				sweepTicks(recording).reduce(
					(widest, tick, index, ticks) =>
						Math.max(widest, tick - (ticks[index - 1] ?? ms(recording.from))),
					0,
				) / 60_000,
			),
			strandedRuns: stranded.length,
			detected: detectedMinutes.length,
			maxDetectionMinutes:
				detectedMinutes.length === 0 ? undefined : Math.max(...detectedMinutes),
			strandedMinutesRecorded: Math.round(
				stranded.reduce((sum, entry) => sum + entry.actualWaitMinutes, 0),
			),
			strandedMinutesWithSweep: Math.round(
				stranded.reduce(
					(sum, entry) =>
						sum +
						Math.min(
							entry.actualWaitMinutes,
							entry.detectionMinutes ?? entry.actualWaitMinutes,
						),
					0,
				),
			),
			flaggedOnLivePools: livePoolFlags.length,
			detections: stranded,
			livePoolFlags,
		},
		trafficShares: measureTrafficShares(),
		unprovenShare: UNPROVEN_POOL_TRAFFIC_SHARE,
	};
}

export function readRecording(path: string): Recording {
	const raw = readFileSync(path);
	const text = path.endsWith(".gz")
		? gunzipSync(raw).toString("utf8")
		: raw.toString("utf8");
	const recording = parseRecording(parseJson(text));
	if (!recording) throw new Error(`${path} is not a ${RECORDING_KIND} v1`);
	return recording;
}

const textOrNull = (value: JsonValue | undefined) =>
	value === null ? null : (asText(value) ?? undefined);

function parseJob(value: JsonValue): RecordedJob | undefined {
	const job = asObject(value);
	const id = asNumber(job?.id);
	const name = asText(job?.name);
	const createdAt = asText(job?.createdAt);
	const startedAt = textOrNull(job?.startedAt);
	const completedAt = textOrNull(job?.completedAt);
	const conclusion = textOrNull(job?.conclusion);
	const runnerName = textOrNull(job?.runnerName);
	const labels = asList(job?.labels).flatMap((label) => asText(label) ?? []);
	if (
		id === undefined ||
		name === undefined ||
		createdAt === undefined ||
		startedAt === undefined ||
		completedAt === undefined ||
		conclusion === undefined ||
		runnerName === undefined
	)
		return undefined;
	return {
		id,
		name,
		labels,
		createdAt,
		startedAt,
		completedAt,
		conclusion,
		runnerName,
	};
}

function parseRun(value: JsonValue): RecordedRun | undefined {
	const run = asObject(value);
	const id = asNumber(run?.id);
	const path = asText(run?.path);
	const event = asText(run?.event);
	const createdAt = asText(run?.createdAt);
	const headSha = asText(run?.headSha);
	if (
		id === undefined ||
		path === undefined ||
		event === undefined ||
		createdAt === undefined ||
		headSha === undefined
	)
		return undefined;
	const attempts: RecordedAttempt[] = [];
	for (const entry of asList(run?.attempts)) {
		const attempt = asObject(entry);
		const number = asNumber(attempt?.attempt);
		const startedAt = asText(attempt?.startedAt);
		const listed = asList(attempt?.jobs);
		const jobs = listed.flatMap((job) => parseJob(job) ?? []);
		if (
			number === undefined ||
			startedAt === undefined ||
			jobs.length !== listed.length
		)
			return undefined;
		attempts.push({ attempt: number, startedAt, jobs });
	}
	return { id, path, event, createdAt, headSha, attempts };
}

function parseDecision(value: JsonValue): RecordedDecision | undefined {
	const decision = asObject(value);
	const notice = asObject(decision?.notice);
	const runId = asNumber(decision?.runId);
	const attempt = asNumber(decision?.attempt);
	const workflow = asText(decision?.workflow);
	const decidedAt = asText(decision?.decidedAt);
	const fields = ["tier", "runner", "slip", "why", "refusedBy"].map((key) =>
		asText(notice?.[key]),
	);
	const [tier, runner, slip, why, refusedBy] = fields;
	if (
		runId === undefined ||
		attempt === undefined ||
		workflow === undefined ||
		decidedAt === undefined ||
		tier === undefined ||
		runner === undefined ||
		slip === undefined ||
		why === undefined ||
		refusedBy === undefined
	)
		return undefined;
	return {
		runId,
		attempt,
		workflow,
		decidedAt,
		notice: { tier, runner, slip, why, refusedBy },
	};
}

export function parseRecording(
	value: JsonValue | undefined,
): Recording | undefined {
	const body = asObject(value);
	const repository = asText(body?.repository);
	const from = asText(body?.from);
	const to = asText(body?.to);
	const capturedAt = asText(body?.capturedAt);
	const configCommit = asText(body?.configCommit);
	const config = asText(body?.config);
	if (
		body?.v !== 1 ||
		body.kind !== RECORDING_KIND ||
		repository === undefined ||
		from === undefined ||
		to === undefined ||
		capturedAt === undefined ||
		configCommit === undefined ||
		config === undefined
	)
		return undefined;
	const listedRuns = asList(body.runs);
	const runs = listedRuns.flatMap((run) => parseRun(run) ?? []);
	const listedDecisions = asList(body.decisions);
	const decisions = listedDecisions.flatMap(
		(decision) => parseDecision(decision) ?? [],
	);
	if (
		runs.length !== listedRuns.length ||
		decisions.length !== listedDecisions.length
	)
		return undefined;
	return {
		v: 1,
		kind: RECORDING_KIND,
		repository,
		from,
		to,
		capturedAt,
		configCommit,
		config,
		runs,
		decisions,
	};
}

export function ghGet(path: string, cacheDir?: string): JsonValue {
	const cached = cacheDir
		? join(cacheDir, `${createHash("sha256").update(path).digest("hex")}.json`)
		: undefined;
	if (cached && existsSync(cached))
		return parseJson(readFileSync(cached, "utf8")) ?? null;
	for (let attempt = 1; ; attempt += 1) {
		try {
			const out = execFileSync("gh", ["api", path], {
				encoding: "utf8",
				maxBuffer: 64 * 1024 * 1024,
				stdio: ["ignore", "pipe", "pipe"],
			});
			if (cached) writeFileSync(cached, out);
			return parseJson(out) ?? null;
		} catch (error) {
			if (attempt >= 5) throw error;
			execFileSync("sleep", [String(2 ** attempt)]);
		}
	}
}

export function capture(input: {
	repository: string;
	from: string;
	to: string;
	listFrom: string;
	configCommit: string;
	get?: (path: string) => JsonValue;
}): Recording {
	const get = input.get ?? ghGet;
	const repo = `repos/${input.repository}`;
	const listed: JsonValue[] = [];
	for (let page = 1; page <= 20; page += 1) {
		const found = asList(
			asObject(
				get(
					`${repo}/actions/runs?created=${input.listFrom}..${input.to}&per_page=100&page=${page}`,
				),
			)?.workflow_runs,
		);
		listed.push(...found);
		if (found.length < 100) break;
	}
	const runs: RecordedRun[] = [];
	const decisions: RecordedDecision[] = [];
	for (const entry of listed) {
		const run = asObject(entry);
		const id = asNumber(run?.id);
		if (!run || id === undefined) continue;
		const path = asText(run.path) ?? "";
		const attempts: RecordedAttempt[] = [];
		const lastAttempt = asNumber(run.run_attempt) ?? 1;
		for (let attempt = 1; attempt <= lastAttempt; attempt += 1) {
			const head =
				attempt === lastAttempt
					? run
					: asObject(get(`${repo}/actions/runs/${id}/attempts/${attempt}`));
			const jobs: RecordedJob[] = [];
			for (let page = 1; page <= 5; page += 1) {
				const found = asList(
					asObject(
						get(
							`${repo}/actions/runs/${id}/attempts/${attempt}/jobs?per_page=100&page=${page}`,
						),
					)?.jobs,
				);
				for (const job of found.map(asObject)) {
					const jobId = asNumber(job?.id);
					if (!job || jobId === undefined) continue;
					jobs.push({
						id: jobId,
						name: asText(job.name) ?? "",
						labels: asList(job.labels).flatMap((label) => asText(label) ?? []),
						createdAt: asText(job.created_at) ?? "",
						startedAt: asText(job.started_at) ?? null,
						completedAt: asText(job.completed_at) ?? null,
						conclusion: asText(job.conclusion) ?? null,
						runnerName: asText(job.runner_name) || null,
					});
				}
				if (found.length < 100) break;
			}
			attempts.push({
				attempt,
				startedAt: asText(head?.run_started_at) ?? asText(run.created_at) ?? "",
				jobs,
			});
			const route = jobs.find((job) => job.name === "Route runners");
			if (
				route?.completedAt &&
				ROUTED_WORKFLOW_PATHS.has(path) &&
				ms(route.completedAt) >= ms(input.from)
			) {
				const annotations = asList(
					get(`${repo}/check-runs/${route.id}/annotations?per_page=100`),
				);
				for (const annotation of annotations.map(asObject)) {
					const notice = asObject(parseJson(asText(annotation?.message) ?? ""));
					if (notice?.v !== 2 || !asText(notice.runner)) continue;
					decisions.push({
						runId: id,
						attempt,
						workflow: path.split("/").at(-1) ?? path,
						decidedAt: route.completedAt,
						notice: {
							tier: asText(notice.tier) ?? "",
							runner: asText(notice.runner) ?? "",
							slip: asText(notice.slip) ?? "",
							why: asText(notice.why) ?? "",
							refusedBy: asText(notice.refusedBy) ?? "",
						},
					});
				}
			}
		}
		runs.push({
			id,
			path,
			event: asText(run.event) ?? "",
			createdAt: asText(run.created_at) ?? "",
			headSha: asText(run.head_sha) ?? "",
			attempts,
		});
	}
	const config = execFileSync(
		"git",
		["show", `${input.configCommit}:.hobo/ci.json`],
		{
			encoding: "utf8",
		},
	);
	return {
		v: 1,
		kind: RECORDING_KIND,
		repository: input.repository,
		from: input.from,
		to: input.to,
		capturedAt: new Date().toISOString(),
		configCommit: input.configCommit,
		config,
		runs: runs.sort((left, right) => left.id - right.id),
		decisions: decisions.sort((left, right) =>
			left.decidedAt.localeCompare(right.decidedAt),
		),
	};
}

export async function baselineLadder(ref: string): Promise<Ladder> {
	return (await baselineEngines(ref)).selfHostedLadder;
}

export async function baselineEngines(
	ref: string,
): Promise<{ selfHostedLadder: Ladder; divertSaturatedPrBatch: Divert }> {
	const dir = mkdtempSync(join(tmpdir(), "routing-baseline-"));
	for (const file of [
		"route-runner.mts",
		"runner-routing.mts",
		"pool-routing.mts",
	]) {
		let text: string;
		try {
			text = execFileSync("git", ["show", `${ref}:scripts/ci/${file}`], {
				encoding: "utf8",
				stdio: ["ignore", "pipe", "ignore"],
			});
		} catch (error) {
			if (file === "pool-routing.mts") continue;
			throw error;
		}
		writeFileSync(join(dir, file), text);
	}
	const module: { selfHostedLadder: Ladder; divertSaturatedPrBatch: Divert } =
		await import(pathToFileURL(join(dir, "route-runner.mts")).href);
	return module;
}

function flag(argv: readonly string[], name: string): string | undefined {
	const at = argv.indexOf(`--${name}`);
	return at === -1 ? undefined : argv[at + 1];
}

export async function main(
	argv: readonly string[] = process.argv.slice(2),
): Promise<number> {
	const [command] = argv;
	if (command === "capture") {
		const out = flag(argv, "out");
		const cacheDir = flag(argv, "cache");
		if (cacheDir) mkdirSync(cacheDir, { recursive: true });
		const recording = capture({
			get: (path) => ghGet(path, cacheDir),
			repository: flag(argv, "repository") ?? "Hobo-Labs/HoBo",
			from: flag(argv, "from") ?? "",
			to: flag(argv, "to") ?? "",
			listFrom: flag(argv, "list-from") ?? flag(argv, "from") ?? "",
			configCommit: flag(argv, "config-commit") ?? "HEAD",
		});
		const json = `${JSON.stringify(recording)}\n`;
		if (!out) throw new Error("--out is required");
		writeFileSync(
			out,
			out.endsWith(".gz") ? gzipSync(json, { level: 9 }) : json,
		);
		console.log(
			`captured ${recording.runs.length} runs and ${recording.decisions.length} route decisions into ${out}`,
		);
		return 0;
	}
	if (command === "replay") {
		const recording = readRecording(flag(argv, "recording") ?? "");
		const { selfHostedLadder, divertSaturatedPrBatch } = await import(
			"./route-runner.mts"
		);
		const baselineRef = flag(argv, "baseline-ref");
		const ledgerFile = flag(argv, "ledger");
		const ledger = ledgerFile
			? parseProviderLedger(readFileSync(ledgerFile, "utf8"))
			: undefined;
		if (ledgerFile && !ledger)
			throw new Error(`${ledgerFile} is not a provider ledger`);
		const baseline = baselineRef
			? await baselineEngines(baselineRef)
			: undefined;
		const report = await replay(recording, {
			candidate: selfHostedLadder,
			baseline: baseline?.selfHostedLadder,
			divert: divertSaturatedPrBatch,
			baselineDivert: baseline?.divertSaturatedPrBatch,
			ledger,
			mergeGroupMinHealth: readRunnerRouting(
				readFileSync(RUNNER_ROUTING_PATH, "utf8"),
			)?.mergeGroup.minPoolHealth,
		});
		const out = flag(argv, "out");
		if (out) writeFileSync(out, `${JSON.stringify(report, null, 2)}\n`);
		console.log(
			JSON.stringify(
				{
					...report,
					decisions: { ...report.decisions, replays: undefined },
					modeledProbes: { ...report.modeledProbes, replays: undefined },
					mergeGroup: { ...report.mergeGroup, replays: undefined },
					prBatch: { ...report.prBatch, replays: undefined },
					sweep: { ...report.sweep, detections: undefined },
				},
				null,
				2,
			),
		);
		return 0;
	}
	console.log("usage: routing-replay.mts capture|replay ...");
	return 2;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
	process.exitCode = await main();
}
