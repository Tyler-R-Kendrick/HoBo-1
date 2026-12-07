#!/usr/bin/env node
import { readFileSync } from "node:fs";
import { setTimeout as delay } from "node:timers/promises";
import { pathToFileURL } from "node:url";
import { githubHostedOnly } from "../../.github/actions/ci-runner-preflight/runner-binding.mts";
import {
	LEDGER_WORKFLOW,
	parseLedgerRuns,
	refreshDecision,
} from "./ledger-refresh.mts";
import {
	externalCandidates,
	PROBE_WORKFLOW_PATH,
	ROUTED_WORKFLOW_PATHS,
	type SeenJob,
	seenJobs,
} from "./route-runner.mts";
import {
	asNumber,
	asObject,
	asText,
	type JsonValue,
	parseJson,
	RUNNER_ROUTING_PATH,
	readRunnerRouting,
} from "./runner-routing.mts";

export const STRANDED_AFTER_SECONDS = 5 * 60;
export const BACKLOG_STRANDED_AFTER_SECONDS = 10 * 60;
export const MAX_REROUTES_PER_SWEEP = 10;
export const MAX_REROUTE_ATTEMPT = 3;
export const CANCEL_SETTLE_SECONDS = 120;
export const CANCEL_POLL_SECONDS = 10;
export const PROBE_REFRESH_SECONDS = 5 * 60;
export const SWEEP_WINDOW_SECONDS = 5 * 60;
export const SWEEP_GATE_RUNS = 30;

const asList = (value: JsonValue | undefined): readonly JsonValue[] =>
	Array.isArray(value) ? value : [];

export function probeIsStale(
	probeRunsPage: JsonValue | undefined,
	nowMs: number,
): boolean {
	const newest = asList(asObject(probeRunsPage)?.workflow_runs).reduce<number>(
		(latest, entry) =>
			Math.max(latest, Date.parse(asText(asObject(entry)?.created_at) ?? "")),
		Number.NEGATIVE_INFINITY,
	);
	return !(nowMs - newest < PROBE_REFRESH_SECONDS * 1000);
}
const REROUTABLE_EVENTS: ReadonlySet<string> = new Set([
	"pull_request",
	"push",
	"workflow_dispatch",
	"schedule",
]);

export type SweptRun = Readonly<{
	id: number;
	event: string;
	path: string;
	attempt: number;
	name: string;
	startedAtMs?: number | undefined;
}>;

export type StrandedRun = Readonly<{
	run: SweptRun;
	label: string;
	waitedSeconds: number;
	why: "no-pickup" | "backlog" | "misbound";
}>;

export function sweptRuns(page: JsonValue | undefined): SweptRun[] {
	const runs = asObject(page)?.workflow_runs;
	if (!Array.isArray(runs)) return [];
	return runs.flatMap((entry: JsonValue) => {
		const run = asObject(entry);
		const id = asNumber(run?.id);
		const path = asText(run?.path);
		const event = asText(run?.event);
		const status = asText(run?.status);
		if (
			!run ||
			id === undefined ||
			!path ||
			!event ||
			status === "completed" ||
			path === PROBE_WORKFLOW_PATH ||
			!ROUTED_WORKFLOW_PATHS.has(path)
		)
			return [];
		const startedAtMs = Date.parse(
			asText(run.run_started_at) ?? asText(run.created_at) ?? "",
		);
		const swept = {
			id,
			event,
			path,
			attempt: asNumber(run.run_attempt) ?? 1,
			name: asText(run.name) ?? path,
		};
		return [Number.isFinite(startedAtMs) ? { ...swept, startedAtMs } : swept];
	});
}

export function mayHoldStrandedJobs(
	runs: readonly SweptRun[],
	nowMs: number,
): boolean {
	return runs.some(
		(run) =>
			REROUTABLE_EVENTS.has(run.event) &&
			(run.startedAtMs === undefined ||
				secondsBetween(run.startedAtMs, nowMs) >= STRANDED_AFTER_SECONDS),
	);
}

export function sweepsThisWindow(
	page: JsonValue | undefined,
	ownRunId: number,
	windowSeconds = SWEEP_WINDOW_SECONDS,
): boolean {
	const runs = asList(asObject(page)?.workflow_runs).flatMap((entry) => {
		const run = asObject(entry);
		const id = asNumber(run?.id);
		const createdAtMs = Date.parse(asText(run?.created_at) ?? "");
		return id === undefined || !Number.isFinite(createdAtMs)
			? []
			: [{ id, createdAtMs, conclusion: asText(run?.conclusion) }];
	});
	const own = runs.find((run) => run.id === ownRunId);
	if (!own) return true;
	const windowOf = (ms: number) => Math.floor(ms / (windowSeconds * 1000));
	return !runs.some(
		(run) =>
			run.id < ownRunId &&
			windowOf(run.createdAtMs) === windowOf(own.createdAtMs) &&
			run.conclusion !== "cancelled" &&
			run.conclusion !== "skipped",
	);
}

export function sweptLabels(config: string | undefined): ReadonlySet<string> {
	const routing = readRunnerRouting(config);
	if (!routing) return new Set();
	const { fleet, trunk, local, github } = routing.labels;
	return new Set(
		[
			fleet,
			trunk,
			local,
			...externalCandidates(config, routing.externalPools ?? []).map(
				(candidate) => candidate.label,
			),
		]
			.map((label) => label.toLowerCase())
			.filter((label) => label !== github.toLowerCase()),
	);
}

const GITHUB_HOSTED_RUNNER_GROUP = "GitHub Actions";

const secondsBetween = (fromMs: number, toMs: number) =>
	Math.max(0, Math.floor((toMs - fromMs) / 1000));

export function labelProgressing(
	jobs: readonly SeenJob[],
	label: string,
	nowMs: number,
	windowSeconds = STRANDED_AFTER_SECONDS,
): boolean {
	return jobs.some(
		(job) =>
			job.labels.length === 1 &&
			job.labels[0]?.toLowerCase() === label &&
			job.startedAtMs !== undefined &&
			secondsBetween(job.startedAtMs, nowMs) <= windowSeconds,
	);
}

export function strandedRuns(input: {
	runs: readonly SweptRun[];
	jobsByRun: ReadonlyMap<number, readonly SeenJob[]>;
	probeJobs: readonly SeenJob[];
	labels: ReadonlySet<string>;
	nowMs: number;
}): StrandedRun[] {
	const everyJob = [
		...input.probeJobs,
		...[...input.jobsByRun.values()].flat(),
	];
	const stranded: StrandedRun[] = [];
	for (const run of input.runs) {
		if (!REROUTABLE_EVENTS.has(run.event)) continue;
		const misbound = (input.jobsByRun.get(run.id) ?? []).find(
			(job) =>
				job.startedAtMs !== undefined &&
				job.runnerGroup !== undefined &&
				job.runnerGroup !== GITHUB_HOSTED_RUNNER_GROUP &&
				githubHostedOnly(job.labels),
		);
		if (misbound?.startedAtMs !== undefined) {
			stranded.push({
				run,
				label: misbound.labels.join(","),
				waitedSeconds: secondsBetween(misbound.startedAtMs, input.nowMs),
				why: "misbound",
			});
			continue;
		}
		const waiting = (input.jobsByRun.get(run.id) ?? []).flatMap((job) => {
			const label = job.labels[0]?.toLowerCase();
			return job.labels.length === 1 &&
				label !== undefined &&
				input.labels.has(label) &&
				job.startedAtMs === undefined &&
				job.abandonedAtMs === undefined
				? [
						{
							label,
							waitedSeconds: secondsBetween(job.createdAtMs, input.nowMs),
						},
					]
				: [];
		});
		const worst = waiting
			.map((job) => ({
				...job,
				why:
					job.waitedSeconds >= STRANDED_AFTER_SECONDS &&
					!labelProgressing(everyJob, job.label, input.nowMs)
						? ("no-pickup" as const)
						: job.waitedSeconds >= BACKLOG_STRANDED_AFTER_SECONDS
							? ("backlog" as const)
							: undefined,
			}))
			.filter(
				(job): job is typeof job & { why: "no-pickup" | "backlog" } =>
					job.why !== undefined,
			)
			.sort((left, right) => right.waitedSeconds - left.waitedSeconds)[0];
		if (worst)
			stranded.push({
				run,
				label: worst.label,
				waitedSeconds: worst.waitedSeconds,
				why: worst.why,
			});
	}
	return stranded.sort(
		(left, right) => right.waitedSeconds - left.waitedSeconds,
	);
}

type Fetch = typeof fetch;

export type RerouteIo = Readonly<{
	fetch: Fetch;
	now: () => number;
	sleep: (seconds: number) => Promise<void>;
	log: (line: string) => void;
	config: string | undefined;
}>;

const isTransient = (message: string) =>
	/ answered (429|5\d\d)$/u.test(message);

export const READ_ATTEMPTS = 4;
export const READ_BACKOFF_SECONDS = 1;

const escapeCommand = (message: string) =>
	message.replace(/%/gu, "%25").replace(/\r/gu, "%0D").replace(/\n/gu, "%0A");

export async function main(
	env: NodeJS.ProcessEnv = process.env,
	io: RerouteIo = {
		fetch,
		now: Date.now,
		sleep: (seconds) => delay(seconds * 1000),
		log: (line) => console.log(line),
		config: (() => {
			try {
				return readFileSync(RUNNER_ROUTING_PATH, "utf8");
			} catch {
				return undefined;
			}
		})(),
	},
): Promise<number> {
	const token = env.GITHUB_TOKEN ?? "";
	const repository = env.GITHUB_REPOSITORY ?? "";
	const api = (env.GITHUB_API_URL ?? "https://api.github.com").replace(
		/\/$/u,
		"",
	);
	if (!token || !/^[\w.-]+\/[\w.-]+$/u.test(repository)) {
		io.log("reroute-stranded: GITHUB_TOKEN and GITHUB_REPOSITORY are required");
		return 2;
	}
	const dryRun = env.REROUTE_STRANDED_DRY_RUN !== "false";
	const headers = {
		accept: "application/vnd.github+json",
		authorization: `Bearer ${token}`,
		"x-github-api-version": "2022-11-28",
	};
	const get = async (path: string): Promise<JsonValue> => {
		for (let attempt = 1; ; attempt += 1) {
			let failure: Error | undefined;
			try {
				const response = await io.fetch(`${api}/repos/${repository}${path}`, {
					headers,
				});
				if (response.ok) return parseJson(await response.text()) ?? null;
				failure = new Error(`${path} answered ${response.status}`);
				if (response.status < 500 && response.status !== 429) throw failure;
			} catch (error) {
				if (failure !== undefined && !isTransient(failure.message)) throw error;
				failure = error instanceof Error ? error : new Error(String(error));
			}
			if (attempt >= READ_ATTEMPTS) throw failure;
			await io.sleep(READ_BACKOFF_SECONDS * 2 ** (attempt - 1));
		}
	};
	const post = (path: string, body?: Readonly<Record<string, string>>) => {
		const init: RequestInit = { method: "POST", headers };
		if (body !== undefined) init.body = JSON.stringify(body);
		return io.fetch(`${api}/repos/${repository}${path}`, init);
	};
	const labels = sweptLabels(io.config);
	if (labels.size === 0) {
		io.log("reroute-stranded: no self-hosted or external label is routed");
		return 0;
	}
	const ownRunId = Number(env.GITHUB_RUN_ID ?? "");
	const gateWorkflow = env.REROUTE_STRANDED_GATE_WORKFLOW ?? "";
	if (
		env.GITHUB_EVENT_NAME === "workflow_run" &&
		/^[\w.-]+\.ya?ml$/u.test(gateWorkflow) &&
		Number.isSafeInteger(ownRunId) &&
		ownRunId > 0
	) {
		const own = await get(
			`/actions/workflows/${gateWorkflow}/runs?event=workflow_run&per_page=${SWEEP_GATE_RUNS}`,
		).catch(() => null);
		if (!sweepsThisWindow(own, ownRunId)) {
			io.log(
				`reroute-stranded: an earlier run already sweeps this ${SWEEP_WINDOW_SECONDS / 60}-minute window`,
			);
			return 0;
		}
	}
	const runs = new Map<number, SweptRun>();
	for (const status of ["queued", "in_progress"])
		for (const run of sweptRuns(
			await get(`/actions/runs?status=${status}&per_page=100`),
		))
			runs.set(run.id, run);
	const jobsByRun = new Map<number, readonly SeenJob[]>();
	const anyOldEnough = mayHoldStrandedJobs([...runs.values()], io.now());
	if (anyOldEnough)
		for (const run of runs.values())
			jobsByRun.set(
				run.id,
				seenJobs(
					await get(`/actions/runs/${run.id}/jobs?filter=latest&per_page=100`),
				),
			);
	const probeWorkflow = `/actions/workflows/${PROBE_WORKFLOW_PATH.split("/").at(-1)}`;
	const probeRunsPage = await get(`${probeWorkflow}/runs?per_page=3`).catch(
		() => null,
	);
	const defaultBranch = env.REROUTE_STRANDED_PROBE_REF ?? "";
	if (probeIsStale(probeRunsPage, io.now()) && defaultBranch !== "") {
		if (dryRun) io.log("reroute-stranded: the fleet probe is stale (dry run)");
		else {
			const dispatched = await post(`${probeWorkflow}/dispatches`, {
				ref: defaultBranch,
			});
			io.log(
				`reroute-stranded: the newest fleet probe is older than ${PROBE_REFRESH_SECONDS / 60} minutes; dispatching one answered ${dispatched.status}`,
			);
		}
	}
	const ledgerWorkflow = `/actions/workflows/${LEDGER_WORKFLOW}`;
	const ledgerRunsPage = await get(`${ledgerWorkflow}/runs?per_page=20`).catch(
		() => undefined,
	);
	if (ledgerRunsPage !== undefined && defaultBranch !== "") {
		const ledger = refreshDecision(parseLedgerRuns(ledgerRunsPage), io.now());
		if (ledger.dispatch && dryRun)
			io.log(`reroute-stranded: ${ledger.reason} (dry run)`);
		else if (ledger.dispatch) {
			const dispatched = await post(`${ledgerWorkflow}/dispatches`, {
				ref: defaultBranch,
			});
			io.log(
				`reroute-stranded: ${ledger.reason}; dispatching the provider ledger answered ${dispatched.status}`,
			);
		}
	}
	const probeJobs: SeenJob[] = [];
	const probeRuns = asObject(probeRunsPage)?.workflow_runs;
	for (const entry of anyOldEnough && Array.isArray(probeRuns)
		? probeRuns
		: []) {
		const id = asNumber(asObject(entry)?.id);
		if (id !== undefined)
			probeJobs.push(
				...seenJobs(
					await get(
						`/actions/runs/${id}/jobs?filter=latest&per_page=100`,
					).catch(() => null),
				),
			);
	}
	const stranded = strandedRuns({
		runs: [...runs.values()],
		jobsByRun,
		probeJobs,
		labels,
		nowMs: io.now(),
	});
	io.log(
		`reroute-stranded: ${runs.size} unfinished routed run(s), ${stranded.length} stranded on ${[...labels].join(", ")}${dryRun ? " (dry run)" : ""}`,
	);
	let failed = 0;
	for (const { run, label, waitedSeconds, why } of stranded.slice(
		0,
		MAX_REROUTES_PER_SWEEP,
	)) {
		const record = (action: string) =>
			io.log(
				`::warning title=hobo-ci-reroute::${escapeCommand(
					JSON.stringify({
						v: 1,
						runId: run.id,
						workflow: run.path.split("/").at(-1),
						attempt: run.attempt,
						runner: label,
						waitedSeconds,
						why,
						action,
					}),
				)}`,
			);
		if (run.attempt >= MAX_REROUTE_ATTEMPT) {
			record("left-for-attempt-limit");
			continue;
		}
		if (dryRun) {
			record("dry-run");
			continue;
		}
		const cancel = await post(`/actions/runs/${run.id}/cancel`);
		if (!cancel.ok && cancel.status !== 409) {
			failed += 1;
			record(`cancel-answered-${cancel.status}`);
			continue;
		}
		const settles = async () => {
			for (
				let waited = 0;
				waited <= CANCEL_SETTLE_SECONDS;
				waited += CANCEL_POLL_SECONDS
			) {
				const state = asObject(
					await get(`/actions/runs/${run.id}`).catch(() => null),
				);
				if (asText(state?.status) === "completed") return true;
				await io.sleep(CANCEL_POLL_SECONDS);
			}
			return false;
		};
		const forced = !(await settles());
		if (forced) {
			await post(`/actions/runs/${run.id}/force-cancel`);
			if (!(await settles())) {
				failed += 1;
				record("cancel-did-not-settle");
				continue;
			}
		}
		const rerun = await post(`/actions/runs/${run.id}/rerun`);
		if (!rerun.ok) {
			failed += 1;
			record(`rerun-answered-${rerun.status}`);
			continue;
		}
		record(forced ? "rerouted-after-force-cancel" : "rerouted");
	}
	return failed > 0 ? 1 : 0;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
	process.exitCode = await main();
}
