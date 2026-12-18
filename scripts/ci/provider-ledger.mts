import { appendFileSync, readdirSync, readFileSync } from "node:fs";
import { pathToFileURL } from "node:url";
import {
	externalCandidates,
	type JsonValue,
	ledgerObservation,
	PROVIDER_LEDGER_KIND,
	PROVIDER_LEDGER_REF,
	parseProviderLedger,
	type QueueReader,
	utcMonth,
	wholeNumber,
} from "./route-runner.mts";
import { writeRoutingSlip } from "./routing-slip-probe.mts";
import {
	asObject,
	asText,
	parseJson,
	RUNNER_ROUTING_PATH,
	readRoutingSlip,
} from "./runner-routing.mts";

export const MAX_RUNS_PER_SCAN = 3000;
export const READ_PARALLELISM = 8;
export const SCAN_TIME_BUDGET_MS = 6 * 60 * 1000;
export const JOB_PAGE_SIZE = 50;
export const MAX_JOB_PAGES_PER_RUN = 10;
export const READ_ATTEMPTS = 5;
export const READ_BASE_DELAY_MS = 1000;
export const READ_MAX_DELAY_MS = 30_000;
export const SCAN_WINDOW_MS = 60 * 60 * 1000;
export const MAX_RUNS_PER_WINDOW = 1000;
export const WORKFLOWS_DIR = ".github/workflows";
export const ROUTE_MARKER = "route-runner";
export const RATE_RESERVE = 300;

export class RateReserveReached extends Error {}

export type LedgerState = Readonly<{
	month: string;
	cursorCreatedAtMs: number;
	cursorRunId: number;
	openRunIds: readonly number[];
	settled: Readonly<Record<string, number>>;
	lastPickupAtMs: Readonly<Record<string, number>>;
}>;

export type LedgerScan = Readonly<{
	state: LedgerState;
	complete: boolean;
	coveredThroughMs: number;
	interrupted?: string;
	paused?: string;
	minutes: Readonly<Record<string, number>>;
}>;

type ListedRun = Readonly<{
	id: number;
	createdAtMs: number;
	completed: boolean;
	path: string | undefined;
}>;

export type WorkflowFile = Readonly<{ path: string; text: string }>;

function routesThroughProviderRelay(text: string): boolean {
	return text.split(/^ {2}[\w-]+:[ \t]*$/mu).some((job) => {
		if (
			!/^ {4}uses: relayrunner\/actions\/\.github\/workflows\/relay\.yml@/mu.test(
				job,
			)
		)
			return false;
		const inputs = /^ {4}with:([^\n]*(?:\n {6}[^\n]*)*)/mu.exec(job)?.[1];
		return (
			inputs === undefined ||
			!/^\s*(?:\{\s*)?github:\s*['"]?ubuntu-latest['"]?\s*\}?\s*$/u.test(inputs)
		);
	});
}

export function unroutedWorkflows(
	workflows: readonly WorkflowFile[],
	labels: readonly string[],
): ReadonlySet<string> {
	return new Set(
		workflows
			.filter(
				({ text }) =>
					!text.includes(ROUTE_MARKER) &&
					!routesThroughProviderRelay(text) &&
					!labels.some((label) => text.includes(label)),
			)
			.map(({ path }) => path),
	);
}

const list = (value: JsonValue | undefined): readonly JsonValue[] =>
	Array.isArray(value) ? value : [];

const whole = (value: JsonValue | undefined) => wholeNumber(value, 0);

function counts(value: JsonValue | undefined) {
	return Object.fromEntries(
		Object.entries(asObject(value) ?? {}).flatMap(([key, entry]) => {
			const n = whole(entry);
			return n === undefined ? [] : [[key, n] as const];
		}),
	);
}

export function ledgerState(
	text: string | undefined,
	nowMs: number,
): LedgerState {
	const month = utcMonth(nowMs);
	const body = asObject(parseJson(text ?? ""));
	const cursor = asObject(body?.cursor);
	const monthStartMs = Date.parse(`${month}-01T00:00:00Z`);
	const createdAtMs = whole(cursor?.createdAtMs);
	if (
		!parseProviderLedger(text ?? "") ||
		asText(body?.month) !== month ||
		whole(cursor?.runId) === undefined ||
		createdAtMs === undefined ||
		createdAtMs < monthStartMs
	)
		return {
			month,
			cursorCreatedAtMs: monthStartMs,
			cursorRunId: 0,
			openRunIds: [],
			settled: {},
			lastPickupAtMs: {},
		};
	return {
		month,
		cursorCreatedAtMs: createdAtMs,
		cursorRunId: whole(cursor?.runId) ?? 0,
		openRunIds: list(cursor?.openRunIds).flatMap((id) => whole(id) ?? []),
		settled: counts(cursor?.settled),
		lastPickupAtMs: counts(cursor?.lastPickupAtMs),
	};
}

export function jobMinutes(
	job: JsonValue,
	label: string,
	nowMs: number,
): number | undefined {
	const body = asObject(job);
	const labels = list(body?.labels).flatMap((entry) => asText(entry) ?? []);
	if (labels.length !== 1 || labels[0]?.toLowerCase() !== label)
		return undefined;
	const startedAtMs = Date.parse(asText(body?.started_at) ?? "");
	if (!asText(body?.runner_name) || Number.isNaN(startedAtMs)) return undefined;
	const completedAtMs = Date.parse(asText(body?.completed_at) ?? "");
	const endMs = Number.isNaN(completedAtMs) ? nowMs : completedAtMs;
	return Math.max(1, Math.ceil(Math.max(0, endMs - startedAtMs) / 60_000));
}

const after = (
	run: Pick<ListedRun, "id" | "createdAtMs">,
	state: LedgerState,
) =>
	run.createdAtMs > state.cursorCreatedAtMs ||
	(run.createdAtMs === state.cursorCreatedAtMs && run.id > state.cursorRunId);

async function runsInWindow(
	read: QueueReader,
	repository: string,
	fromMs: number,
	toMs: number,
): Promise<ListedRun[] | undefined> {
	const range = `${new Date(fromMs).toISOString()}..${new Date(toMs - 1000).toISOString()}`;
	const runs: ListedRun[] = [];
	for (let page = 1; page <= MAX_RUNS_PER_WINDOW / 100; page++) {
		const body = asObject(
			await read(
				`/repos/${repository}/actions/runs?created=${encodeURIComponent(range)}&per_page=100&page=${page}`,
			),
		);
		if ((whole(body?.total_count) ?? 0) > MAX_RUNS_PER_WINDOW) return undefined;
		const entries = list(body?.workflow_runs).flatMap((entry) => {
			const run = asObject(entry);
			const id = whole(run?.id);
			const createdAtMs = Date.parse(asText(run?.created_at) ?? "");
			const path = asText(run?.path);
			return id === undefined || Number.isNaN(createdAtMs)
				? []
				: [
						{
							id,
							createdAtMs,
							completed: asText(run?.status) === "completed",
							path,
						},
					];
		});
		runs.push(...entries);
		if (entries.length < 100) break;
	}
	return runs;
}

export async function scanProviderLedger(input: {
	read: QueueReader;
	repository: string;
	labels: readonly string[];
	previous: string | undefined;
	nowMs: number;
	maxRuns?: number;
	parallelism?: number;
	clock?: () => number;
	stopAtMs?: number;
	unrouted?: ReadonlySet<string>;
}): Promise<LedgerScan> {
	const counted = (path: string | undefined) =>
		path === undefined || !input.unrouted?.has(path);
	const start = ledgerState(input.previous, input.nowMs);
	const settled = { ...start.settled };
	const lastPickupAtMs = { ...start.lastPickupAtMs };
	const pending: Record<string, number> = {};
	const budget = input.maxRuns ?? MAX_RUNS_PER_SCAN;
	const parallelism = Math.max(1, input.parallelism ?? READ_PARALLELISM);
	const clock = input.clock ?? Date.now;
	const outOfTime = () =>
		input.stopAtMs !== undefined && clock() >= input.stopAtMs;
	type RunJobs = Readonly<{
		perRun: Record<string, number>;
		pickups: Record<string, number>;
	}>;
	const readJobs = async (runId: number): Promise<RunJobs> => {
		const perRun: Record<string, number> = {};
		const pickups: Record<string, number> = {};
		for (let page = 1; page <= MAX_JOB_PAGES_PER_RUN; page++) {
			const jobs = list(
				asObject(
					await input.read(
						`/repos/${input.repository}/actions/runs/${runId}/jobs?filter=all&per_page=${JOB_PAGE_SIZE}&page=${page}`,
					),
				)?.jobs,
			);
			for (const job of jobs)
				for (const label of input.labels) {
					const minutes = jobMinutes(job, label, input.nowMs);
					if (minutes === undefined) continue;
					perRun[label] = (perRun[label] ?? 0) + minutes;
					pickups[label] = Math.max(
						pickups[label] ?? 0,
						Date.parse(asText(asObject(job)?.started_at) ?? ""),
					);
				}
			if (jobs.length < JOB_PAGE_SIZE) break;
		}
		return { perRun, pickups };
	};
	const add = (
		into: Record<string, number>,
		perRun: Record<string, number>,
	) => {
		for (const [label, minutes] of Object.entries(perRun))
			into[label] = (into[label] ?? 0) + minutes;
	};
	const openRunIds: number[] = [];
	const apply = (
		run: Readonly<{ id: number; completed: boolean }>,
		{ perRun, pickups }: RunJobs,
	) => {
		for (const [label, at] of Object.entries(pickups))
			lastPickupAtMs[label] = Math.max(lastPickupAtMs[label] ?? 0, at);
		if (run.completed) add(settled, perRun);
		else {
			add(pending, perRun);
			openRunIds.push(run.id);
		}
	};
	const settle = async (run: Readonly<{ id: number; completed: boolean }>) =>
		apply(run, await readJobs(run.id));
	let reads = 0;
	let complete = true;
	let cursorCreatedAtMs = start.cursorCreatedAtMs;
	let cursorRunId = start.cursorRunId;
	let interrupted: string | undefined;
	let paused: string | undefined;
	const attempt = async <T,>(step: () => Promise<T>) => {
		try {
			return { ok: true as const, value: await step() };
		} catch (error) {
			if (error instanceof RateReserveReached) paused = error.message;
			else interrupted = error instanceof Error ? error.message : String(error);
			complete = false;
			return { ok: false as const };
		}
	};
	const reopened = new Set(start.openRunIds);
	const reconcile = async (): Promise<boolean> => {
		for (const [index, id] of start.openRunIds.entries()) {
			const done = await attempt(async () => {
				const run = asObject(
					await input.read(`/repos/${input.repository}/actions/runs/${id}`),
				);
				await settle({ id, completed: asText(run?.status) === "completed" });
			});
			if (!done.ok) {
				for (const rest of start.openRunIds.slice(index)) openRunIds.push(rest);
				return false;
			}
			reads += 1;
		}
		for (const status of ["queued", "in_progress"]) {
			const listed = await attempt(() =>
				input.read(
					`/repos/${input.repository}/actions/runs?status=${status}&per_page=100`,
				),
			);
			if (!listed.ok) return false;
			for (const entry of list(asObject(listed.value)?.workflow_runs)) {
				const run = asObject(entry);
				const id = whole(run?.id);
				const createdAtMs = Date.parse(asText(run?.created_at) ?? "");
				if (
					id === undefined ||
					Number.isNaN(createdAtMs) ||
					!counted(asText(run?.path)) ||
					reopened.has(id) ||
					after({ id, createdAtMs }, start)
				)
					continue;
				reopened.add(id);
				if (!(await attempt(() => settle({ id, completed: false }))).ok) {
					openRunIds.push(id);
					return false;
				}
				reads += 1;
			}
		}
		return true;
	};
	const reconciled = await reconcile();
	scanWindows: for (
		let fromMs = start.cursorCreatedAtMs - (start.cursorCreatedAtMs % 1000);
		fromMs <= input.nowMs && complete;
		fromMs += SCAN_WINDOW_MS
	) {
		const listed = await attempt(() =>
			runsInWindow(
				input.read,
				input.repository,
				fromMs,
				fromMs + SCAN_WINDOW_MS,
			),
		);
		if (!listed.ok) break;
		const window = listed.value;
		if (window === undefined) {
			complete = false;
			break;
		}
		const fresh = window
			.filter((run) => after(run, start))
			.sort(
				(left, right) =>
					left.createdAtMs - right.createdAtMs || left.id - right.id,
			);
		for (let next = 0; next < fresh.length; ) {
			while (next < fresh.length && !counted(fresh[next]?.path)) {
				const run = fresh[next++] as ListedRun;
				cursorCreatedAtMs = run.createdAtMs;
				cursorRunId = run.id;
			}
			if (next >= fresh.length) break;
			if (reads >= budget || outOfTime()) {
				complete = false;
				break scanWindows;
			}
			const batch: ListedRun[] = [];
			let toRead = 0;
			while (
				next < fresh.length &&
				toRead < Math.min(parallelism, budget - reads)
			) {
				const run = fresh[next++] as ListedRun;
				batch.push(run);
				if (counted(run.path)) toRead += 1;
			}
			const results = await Promise.all(
				batch.map((run) =>
					counted(run.path)
						? attempt(() => readJobs(run.id))
						: Promise.resolve(undefined),
				),
			);
			for (const [index, run] of batch.entries()) {
				const result = results[index];
				if (result !== undefined) {
					if (!result.ok) break scanWindows;
					apply(run, result.value);
					reads += 1;
				}
				cursorCreatedAtMs = run.createdAtMs;
				cursorRunId = run.id;
			}
		}
	}
	const minutes: Record<string, number> = {};
	for (const label of input.labels)
		minutes[label] = (settled[label] ?? 0) + (pending[label] ?? 0);
	const scan = {
		state: {
			month: start.month,
			cursorCreatedAtMs,
			cursorRunId,
			openRunIds,
			settled,
			lastPickupAtMs,
		},
		complete,
		coveredThroughMs: complete
			? input.nowMs
			: reconciled
				? Math.min(cursorCreatedAtMs, input.nowMs)
				: 0,
		minutes,
	} satisfies LedgerScan;
	const stopped = paused === undefined ? scan : { ...scan, paused };
	return interrupted === undefined ? stopped : { ...stopped, interrupted };
}

const retryable = (status: number, headers: Headers) =>
	status === 429 ||
	status >= 500 ||
	(status === 403 && headers.has("retry-after"));

export function retryDelayMs(
	attempt: number,
	retryAfter: string | null | undefined,
	nowMs: number,
): number {
	const backoff = Math.min(
		READ_MAX_DELAY_MS,
		READ_BASE_DELAY_MS * 2 ** (attempt - 1),
	);
	const text = retryAfter?.trim() ?? "";
	if (!text) return backoff;
	const seconds = Number(text);
	const askedMs = Number.isFinite(seconds)
		? seconds * 1000
		: Date.parse(text) - nowMs;
	return Number.isNaN(askedMs)
		? backoff
		: Math.min(READ_MAX_DELAY_MS, Math.max(backoff, askedMs));
}

export function githubReader(input: {
	apiUrl: string;
	headers: Readonly<Record<string, string>>;
	fetch: typeof fetch;
	sleep?: (ms: number) => Promise<void>;
	now?: () => number;
	attempts?: number;
	reserve?: number;
}): QueueReader {
	const reserve = input.reserve ?? RATE_RESERVE;
	let remaining: number | undefined;
	const sleep =
		input.sleep ??
		((ms: number) => new Promise<void>((done) => setTimeout(done, ms)));
	const now = input.now ?? Date.now;
	const attempts = input.attempts ?? READ_ATTEMPTS;
	return async (path) => {
		if (remaining !== undefined && remaining < reserve)
			throw new RateReserveReached(
				`${remaining} GitHub API requests are left this hour, under the reserve of ${reserve} kept for routing`,
			);
		for (let attempt = 1; ; attempt++) {
			let response: Response | undefined;
			let failure = "GitHub did not answer";
			try {
				response = await input.fetch(`${input.apiUrl}${path}`, {
					headers: input.headers,
					signal: AbortSignal.timeout(20_000),
				});
				const left = Number(
					response.headers.get("x-ratelimit-remaining") ?? "",
				);
				if (
					response.headers.has("x-ratelimit-remaining") &&
					Number.isFinite(left)
				)
					remaining = left;
				if (response.ok) {
					const text = await response.text();
					return parseJson(text) ?? null;
				}
			} catch (error) {
				response = undefined;
				failure = error instanceof Error ? error.message : String(error);
			}
			if (response) {
				await response.body?.cancel().catch(() => undefined);
				failure = `GitHub answered ${response.status}`;
				if (!retryable(response.status, response.headers))
					throw new Error(failure);
			}
			if (attempt >= attempts)
				throw new Error(`${failure} after ${attempt} attempts on ${path}`);
			await sleep(
				retryDelayMs(attempt, response?.headers.get("retry-after"), now()),
			);
		}
	};
}

export function ledgerMessage(scan: LedgerScan, nowMs: number): string {
	const labels: Record<string, { minutes: number; lastPickupAtMs?: number }> =
		{};
	for (const [label, minutes] of Object.entries(scan.minutes)) {
		const pickup = scan.state.lastPickupAtMs[label];
		labels[label] =
			pickup === undefined ? { minutes } : { minutes, lastPickupAtMs: pickup };
	}
	return JSON.stringify({
		v: 1,
		kind: PROVIDER_LEDGER_KIND,
		month: scan.state.month,
		observedAtMs: scan.complete ? nowMs : scan.coveredThroughMs,
		labels,
		cursor: {
			createdAtMs: scan.state.cursorCreatedAtMs,
			runId: scan.state.cursorRunId,
			openRunIds: scan.state.openRunIds,
			settled: scan.state.settled,
			lastPickupAtMs: scan.state.lastPickupAtMs,
		},
	});
}

export function probeLabels(
	config: string | undefined,
	message: string,
	nowMs: number,
): string[] {
	const ledger = parseProviderLedger(message);
	if (!ledger) return [];
	return externalCandidates(config, []).flatMap((candidate) => {
		if (candidate.includedMinutesPerMonth === undefined) return [];
		try {
			return ledgerObservation(candidate, ledger, nowMs).minutesRemaining > 0
				? [candidate.label]
				: [];
		} catch {
			return [];
		}
	});
}

export function ledgerLabels(config: string | undefined): string[] {
	return externalCandidates(config, [])
		.filter((candidate) => candidate.includedMinutesPerMonth !== undefined)
		.map((candidate) => candidate.label);
}

async function main(): Promise<void> {
	const repository = process.env.GITHUB_REPOSITORY ?? "";
	const token = process.env.GITHUB_TOKEN ?? "";
	const apiUrl = process.env.GITHUB_API_URL ?? "https://api.github.com";
	if (!repository || !token)
		throw new Error("GITHUB_REPOSITORY and GITHUB_TOKEN are required");
	const config = readFileSync(RUNNER_ROUTING_PATH, "utf8");
	const labels = ledgerLabels(config);
	const headers = {
		accept: "application/vnd.github+json",
		authorization: `Bearer ${token}`,
		"x-github-api-version": "2022-11-28",
	};
	const read = githubReader({ apiUrl, headers, fetch });
	const previous = await readRoutingSlip({
		apiUrl,
		repository,
		token,
		ref: PROVIDER_LEDGER_REF,
	});
	const nowMs = Date.now();
	const stopAtMs = nowMs + SCAN_TIME_BUDGET_MS;
	const workflows = readdirSync(WORKFLOWS_DIR)
		.filter((name) => /\.ya?ml$/u.test(name))
		.map((name) => {
			const path = `${WORKFLOWS_DIR}/${name}`;
			return { path, text: readFileSync(path, "utf8") };
		});
	const scan = await scanProviderLedger({
		read,
		repository,
		labels,
		previous: previous.kind === "found" ? previous.text : undefined,
		nowMs,
		stopAtMs,
		unrouted: unroutedWorkflows(workflows, labels),
	});
	const message = ledgerMessage(scan, nowMs);
	const saved = await saveLedger({
		interrupted: scan.interrupted,
		message,
		write: async (text) => {
			await writeRoutingSlip({
				apiUrl,
				repository,
				token,
				fetch,
				ref: PROVIDER_LEDGER_REF,
				message: text,
			});
		},
		log: (line) => console.log(line),
	});
	if (!saved.ok) process.exitCode = 1;
	if (scan.paused)
		console.log(
			`::notice title=Provider ledger::Scan paused and will resume next run: ${escapeWorkflowCommand(scan.paused)}`,
		);
	if (process.env.GITHUB_OUTPUT)
		appendFileSync(
			process.env.GITHUB_OUTPUT,
			`labels=${JSON.stringify(saved.written ? probeLabels(config, message, nowMs) : [])}\n`,
		);
}

export async function saveLedger(input: {
	interrupted: string | undefined;
	message: string;
	write: (message: string) => Promise<void>;
	log: (line: string) => void;
}): Promise<{ ok: boolean; written: boolean }> {
	try {
		await input.write(input.message);
	} catch (error) {
		const reason = error instanceof Error ? error.message : String(error);
		const stopped =
			input.interrupted === undefined
				? ""
				: `; the scan had also stopped early: ${input.interrupted}`;
		input.log(
			`::warning title=Provider ledger::Progress was not saved: ${escapeWorkflowCommand(`${reason}${stopped}`)}`,
		);
		return { ok: false, written: false };
	}
	input.log(input.message);
	if (input.interrupted === undefined) return { ok: true, written: true };
	input.log(
		`::warning title=Provider ledger::Scan stopped early and kept its progress: ${escapeWorkflowCommand(input.interrupted)}`,
	);
	return { ok: false, written: true };
}

const escapeWorkflowCommand = (text: string) =>
	text.replace(/%/gu, "%25").replace(/\r/gu, "%0D").replace(/\n/gu, "%0A");

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) {
	if (process.argv.includes("--labels")) {
		const labels = ledgerLabels(readFileSync(RUNNER_ROUTING_PATH, "utf8"));
		console.log(JSON.stringify(labels));
	} else await main();
}
