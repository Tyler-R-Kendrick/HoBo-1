#!/usr/bin/env node
import { execFile, execFileSync } from "node:child_process";
import { appendFileSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { gunzipSync, gzipSync } from "node:zlib";
import {
	asList,
	asNumber,
	asObject,
	asText,
	createHttp,
	type Http,
	ISSUE_LABEL,
	type JsonValue,
	parseJson,
	RateLimited,
} from "./ci-health.mts";

export const MERGE_FLOW_SIGNALS = ["M1", "M2", "M3"] as const;
export type MergeFlowSignal = (typeof MERGE_FLOW_SIGNALS)[number];

export const MERGE_FLOW_SIGNAL_NAMES = {
	M1: "stack not draining",
	M2: "landing stalled",
	M3: "queue dwell",
} as const satisfies Readonly<Record<MergeFlowSignal, string>>;

export const ARTIFACT_NAME = "merge-flow-report";
export const REPORT_FILE = "merge-flow-report.json";
export const THRESHOLDS_CUE = join(
	import.meta.dirname,
	"data-models",
	"merge_flow.cue",
);
export const MAIN_BRANCH = "main";
export const MERGED_REMOVAL_TOLERANCE_MS = 120_000;

const PAGE_SIZE = 100;
const MAX_EVENT_PAGES = 40;
const MAX_RUN_PAGES_PER_SLICE = 10;
const EVENT_READ_CONCURRENCY = 4;
const HOUR_MS = 3_600_000;
const MINUTE_MS = 60_000;

export type Thresholds = Readonly<{
	windowHours: number;
	minIntervalMinutes: number;
	slowGapMinutes: number;
	maxLandingGapMinutes: number;
	maxStackLayers: number;
	maxStackAgeHours: number;
	maxQueueDwellP90Minutes: number;
	maxRequests: number;
}>;

export type LandedPull = Readonly<{
	number: number;
	createdAt: string;
	mergedAt: string;
	readyAt: string | null;
	queuedAt: string | null;
}>;

export type OpenPull = Readonly<{
	number: number;
	base: string;
	head: string;
	draft: boolean;
	createdAt: string;
}>;

export type QueueRemoval = Readonly<{
	number: number;
	at: string;
	byBot: boolean;
	mergedAt: string | null;
}>;

export type RunRecord = Readonly<{
	event: string;
	conclusion: string;
	baseRefs: readonly string[];
}>;

export type Recorded = Readonly<{
	repository: string;
	windowStart: string;
	windowEnd: string;
	landed: readonly LandedPull[];
	open: readonly OpenPull[];
	removals: readonly QueueRemoval[];
	runs: readonly RunRecord[];
	truncated: boolean;
}>;

export type Distribution = Readonly<{
	count: number;
	medianMinutes: number | null;
	p90Minutes: number | null;
}>;

export type Stack = Readonly<{
	bottom: number;
	layers: number;
	pulls: number;
	oldestLayer: number;
	oldestLayerAgeHours: number;
}>;

export type RemovalReason = "merged" | "folded" | "evicted" | "dequeued";
export type RemovalCounts = Record<RemovalReason, number>;
export type EventCounts = Record<string, number>;
export type LandingTimes = Pick<LandedPull, "readyAt" | "queuedAt">;
export type MergedPull = Omit<LandedPull, "readyAt" | "queuedAt">;

export type MergeFlowMetrics = Readonly<{
	landedPerDay: number;
	landings: number;
	gaps: Distribution &
		Readonly<{
			slowCount: number;
			slowTotalMinutes: number;
			currentMinutes: number;
		}>;
	leadTime: Distribution;
	queueTime: Distribution;
	removals: Readonly<RemovalCounts>;
	waitingOnMain: readonly number[];
	stacks: Readonly<{
		count: number;
		deepest: Stack | null;
		oldest: Stack | null;
	}>;
	ci: Readonly<{
		runs: number;
		stackLayerRuns: number;
		cancelledByEvent: Readonly<EventCounts>;
		skippedByEvent: Readonly<EventCounts>;
	}>;
}>;

export type SignalState = "breach" | "clear" | "unknown";

export type SignalResult = Readonly<{
	state: SignalState;
	summary: string;
	evidence: readonly string[];
}>;

export type MergeFlowReport = Readonly<{
	v: 1;
	repository: string;
	windowStart: string;
	windowEnd: string;
	generatedAt: string;
	dryRun: boolean;
	outcome: "breach" | "clear" | "failed";
	failure?: string;
	truncated: boolean;
	requests: number;
	thresholds: Thresholds;
	metrics?: MergeFlowMetrics;
	signals: Readonly<Record<MergeFlowSignal, SignalResult>>;
}>;

function ms(iso: string): number {
	return Date.parse(iso);
}

function minutesBetween(from: string, to: string): number {
	return (ms(to) - ms(from)) / MINUTE_MS;
}

function round(value: number): number {
	return Math.round(value * 10) / 10;
}

function plural(count: number, word: string): string {
	return `${count} ${word}${count === 1 ? "" : "s"}`;
}

export function percentile(
	sorted: readonly number[],
	fraction: number,
): number | null {
	if (sorted.length === 0) return null;
	const rank = Math.max(1, Math.ceil(fraction * sorted.length));
	return round(sorted[rank - 1] ?? 0);
}

export function distribution(minutes: readonly number[]): Distribution {
	const sorted = [...minutes].sort((left, right) => left - right);
	return {
		count: sorted.length,
		medianMinutes: percentile(sorted, 0.5),
		p90Minutes: percentile(sorted, 0.9),
	};
}

export function removalReason(
	removal: QueueRemoval,
	landedOnMain: ReadonlySet<number>,
): RemovalReason {
	if (
		removal.mergedAt !== null &&
		Math.abs(ms(removal.mergedAt) - ms(removal.at)) <=
			MERGED_REMOVAL_TOLERANCE_MS
	)
		return landedOnMain.has(removal.number) ? "merged" : "folded";
	return removal.byBot ? "evicted" : "dequeued";
}

export function buildStacks(
	open: readonly OpenPull[],
	nowIso: string,
): Stack[] {
	const byHead = new Map(open.map((pull) => [pull.head, pull]));
	const children = new Map<number, OpenPull[]>();
	const bottoms: OpenPull[] = [];
	for (const pull of open) {
		const parent =
			pull.base === MAIN_BRANCH ? undefined : byHead.get(pull.base);
		if (parent === undefined || parent.number === pull.number) {
			bottoms.push(pull);
			continue;
		}
		children.set(parent.number, [...(children.get(parent.number) ?? []), pull]);
	}
	const nowMs = ms(nowIso);
	return bottoms.map((bottom) => {
		let layers = 0;
		const members: OpenPull[] = [];
		const seen = new Set<number>();
		let level: OpenPull[] = [bottom];
		while (level.length > 0) {
			layers += 1;
			const next: OpenPull[] = [];
			for (const pull of level) {
				if (seen.has(pull.number)) continue;
				seen.add(pull.number);
				members.push(pull);
				next.push(...(children.get(pull.number) ?? []));
			}
			level = next.filter((pull) => !seen.has(pull.number));
		}
		const ready = members.filter((pull) => !pull.draft);
		const oldest = [...(ready.length > 0 ? ready : members)].sort(
			(left, right) => ms(left.createdAt) - ms(right.createdAt),
		)[0];
		return {
			bottom: bottom.number,
			layers,
			pulls: members.length,
			oldestLayer: oldest?.number ?? bottom.number,
			oldestLayerAgeHours: round(
				(nowMs - ms(oldest?.createdAt ?? nowIso)) / HOUR_MS,
			),
		};
	});
}

function countBy(runs: readonly RunRecord[], conclusion: string) {
	const counts = new Map<string, number>();
	for (const run of runs)
		if (run.conclusion === conclusion)
			counts.set(run.event, (counts.get(run.event) ?? 0) + 1);
	return Object.fromEntries(counts);
}

export function computeMetrics(
	recorded: Recorded,
	thresholds: Thresholds,
): MergeFlowMetrics {
	const landed = [...recorded.landed]
		.filter(
			(pull) =>
				ms(pull.mergedAt) >= ms(recorded.windowStart) &&
				ms(pull.mergedAt) <= ms(recorded.windowEnd),
		)
		.sort((left, right) => ms(left.mergedAt) - ms(right.mergedAt));
	const gapMinutes: number[] = [];
	for (let index = 1; index < landed.length; index++) {
		const previous = landed[index - 1];
		const current = landed[index];
		if (previous && current)
			gapMinutes.push(minutesBetween(previous.mergedAt, current.mergedAt));
	}
	const last = landed.at(-1);
	const currentMinutes = minutesBetween(
		last?.mergedAt ?? recorded.windowStart,
		recorded.windowEnd,
	);
	const allGaps = [...gapMinutes, currentMinutes];
	const slow = allGaps.filter((gap) => gap > thresholds.slowGapMinutes);
	const windowDays =
		(ms(recorded.windowEnd) - ms(recorded.windowStart)) / (24 * HOUR_MS);
	const landedOnMain = new Set(landed.map((pull) => pull.number));
	const removals = {
		merged: 0,
		folded: 0,
		evicted: 0,
		dequeued: 0,
	} satisfies RemovalCounts;
	for (const removal of recorded.removals)
		if (
			ms(removal.at) >= ms(recorded.windowStart) &&
			ms(removal.at) <= ms(recorded.windowEnd)
		)
			removals[removalReason(removal, landedOnMain)] += 1;
	const stacks = buildStacks(recorded.open, recorded.windowEnd);
	const deepest =
		[...stacks].sort(
			(left, right) => right.layers - left.layers || right.pulls - left.pulls,
		)[0] ?? null;
	const oldest =
		[...stacks]
			.filter((stack) => stack.layers >= 2)
			.sort(
				(left, right) => right.oldestLayerAgeHours - left.oldestLayerAgeHours,
			)[0] ?? null;
	return {
		landings: landed.length,
		landedPerDay: windowDays > 0 ? round(landed.length / windowDays) : 0,
		gaps: {
			...distribution(allGaps),
			slowCount: slow.length,
			slowTotalMinutes: round(slow.reduce((sum, gap) => sum + gap, 0)),
			currentMinutes: round(currentMinutes),
		},
		leadTime: distribution(
			landed.map((pull) =>
				minutesBetween(pull.readyAt ?? pull.createdAt, pull.mergedAt),
			),
		),
		queueTime: distribution(
			landed.flatMap((pull) =>
				pull.queuedAt ? [minutesBetween(pull.queuedAt, pull.mergedAt)] : [],
			),
		),
		removals,
		waitingOnMain: recorded.open
			.filter(
				(pull) =>
					pull.base === MAIN_BRANCH &&
					!pull.draft &&
					minutesBetween(pull.createdAt, recorded.windowEnd) >
						thresholds.maxLandingGapMinutes,
			)
			.map((pull) => pull.number)
			.sort((left, right) => left - right),
		stacks: { count: stacks.length, deepest, oldest },
		ci: {
			runs: recorded.runs.length,
			stackLayerRuns: recorded.runs.filter((run) =>
				run.baseRefs.some((base) => base !== MAIN_BRANCH),
			).length,
			cancelledByEvent: countBy(recorded.runs, "cancelled"),
			skippedByEvent: countBy(recorded.runs, "skipped"),
		},
	};
}

function stackLine(label: string, stack: Stack): string {
	return `${label}: #${stack.bottom} at the bottom, ${plural(stack.layers, "layer")} (${plural(stack.pulls, "open PR")}), oldest layer #${stack.oldestLayer} open ${stack.oldestLayerAgeHours} h`;
}

export function signalM1(
	metrics: MergeFlowMetrics,
	thresholds: Thresholds,
): SignalResult {
	const { deepest, oldest } = metrics.stacks;
	const tooDeep =
		deepest !== null && deepest.layers > thresholds.maxStackLayers;
	const tooOld =
		oldest !== null && oldest.oldestLayerAgeHours > thresholds.maxStackAgeHours;
	const evidence = [
		...(deepest ? [stackLine("deepest stack", deepest)] : []),
		...(oldest && oldest.bottom !== deepest?.bottom
			? [stackLine("oldest stack", oldest)]
			: []),
	];
	if (!tooDeep && !tooOld)
		return {
			state: "clear",
			summary: deepest
				? `deepest open stack ${plural(deepest.layers, "layer")}`
				: "no open stacks",
			evidence,
		};
	const reasons = [
		...(tooDeep && deepest
			? [
					`open stack #${deepest.bottom} is ${deepest.layers} layers deep (limit ${thresholds.maxStackLayers})`,
				]
			: []),
		...(tooOld && oldest
			? [
					`stack #${oldest.bottom} has a layer open ${oldest.oldestLayerAgeHours} h (limit ${thresholds.maxStackAgeHours} h)`,
				]
			: []),
	];
	return { state: "breach", summary: reasons.join("; "), evidence };
}

export function signalM2(
	metrics: MergeFlowMetrics,
	thresholds: Thresholds,
): SignalResult {
	const gap = metrics.gaps.currentMinutes;
	const waiting = metrics.waitingOnMain;
	const evidence = [
		`${plural(metrics.landings, "landing")} in the window, ${metrics.landedPerDay} per day`,
		`${plural(metrics.gaps.slowCount, "gap")} over ${thresholds.slowGapMinutes} min, ${metrics.gaps.slowTotalMinutes} min in all`,
		...(waiting.length > 0
			? [
					`ready PRs targeting main: ${waiting
						.slice(0, 20)
						.map((number) => `#${number}`)
						.join(", ")}${waiting.length > 20 ? ", …" : ""}`,
				]
			: []),
	];
	if (gap > thresholds.maxLandingGapMinutes && waiting.length > 0)
		return {
			state: "breach",
			summary: `nothing landed on main for ${Math.round(gap)} min while ${plural(waiting.length, "ready PR")} target it`,
			evidence,
		};
	return {
		state: "clear",
		summary: `last landing ${Math.round(gap)} min ago`,
		evidence,
	};
}

export function signalM3(
	metrics: MergeFlowMetrics,
	thresholds: Thresholds,
): SignalResult {
	const { queueTime, removals } = metrics;
	const evidence = [
		`queue time median ${queueTime.medianMinutes ?? "n/a"} min, p90 ${queueTime.p90Minutes ?? "n/a"} min over ${plural(queueTime.count, "landing")}`,
		`left the queue: ${removals.merged} landed on main, ${removals.folded} merged into a stack branch, ${removals.evicted} evicted by the queue, ${removals.dequeued} removed by a person`,
	];
	if (queueTime.p90Minutes === null)
		return {
			state: "unknown",
			summary: "no queued landing in the window",
			evidence,
		};
	if (queueTime.p90Minutes > thresholds.maxQueueDwellP90Minutes)
		return {
			state: "breach",
			summary: `merge queue p90 ${queueTime.p90Minutes} min (limit ${thresholds.maxQueueDwellP90Minutes} min)`,
			evidence,
		};
	return {
		state: "clear",
		summary: `merge queue p90 ${queueTime.p90Minutes} min`,
		evidence,
	};
}

export type EvaluateOptions = Readonly<{
	thresholds: Thresholds;
	generatedAt: string;
	requests: number;
	dryRun: boolean;
}>;

export function evaluate(
	recorded: Recorded,
	options: EvaluateOptions,
): MergeFlowReport {
	const metrics = computeMetrics(recorded, options.thresholds);
	const signals = {
		M1: signalM1(metrics, options.thresholds),
		M2: signalM2(metrics, options.thresholds),
		M3: signalM3(metrics, options.thresholds),
	};
	return {
		v: 1,
		repository: recorded.repository,
		windowStart: recorded.windowStart,
		windowEnd: recorded.windowEnd,
		generatedAt: options.generatedAt,
		dryRun: options.dryRun,
		outcome: MERGE_FLOW_SIGNALS.some(
			(signal) => signals[signal].state === "breach",
		)
			? "breach"
			: "clear",
		truncated: recorded.truncated,
		requests: options.requests,
		thresholds: options.thresholds,
		metrics,
		signals,
	};
}

function byEvent(counts: Readonly<Record<string, number>>): string {
	const entries = Object.entries(counts).sort(
		(left, right) => right[1] - left[1],
	);
	return entries.length === 0
		? "none"
		: entries.map(([event, count]) => `${event} ${count}`).join(", ");
}

function minutes(value: number | null): string {
	return value === null ? "n/a" : `${value} min`;
}

export function renderReport(report: MergeFlowReport): string {
	const lines = [
		"## Merge flow",
		"",
		`Window ${report.windowStart} to ${report.windowEnd}${report.truncated ? " (truncated)" : ""}, ${plural(report.requests, "request")}.`,
	];
	if (report.failure) lines.push("", `**Failed:** ${report.failure}`);
	const metrics = report.metrics;
	if (metrics) {
		const { gaps, leadTime, queueTime, removals, stacks, ci } = metrics;
		lines.push(
			"",
			"| Metric | Value |",
			"| --- | --- |",
			`| Landed on main | ${metrics.landings} (${metrics.landedPerDay} per day) |`,
			`| Landing gaps | median ${minutes(gaps.medianMinutes)}, p90 ${minutes(gaps.p90Minutes)}, current ${gaps.currentMinutes} min |`,
			`| Gaps over ${report.thresholds.slowGapMinutes} min | ${gaps.slowCount}, ${gaps.slowTotalMinutes} min in all |`,
			`| Lead time (ready to merged) | median ${minutes(leadTime.medianMinutes)}, p90 ${minutes(leadTime.p90Minutes)} |`,
			`| Merge queue time | median ${minutes(queueTime.medianMinutes)}, p90 ${minutes(queueTime.p90Minutes)} over ${queueTime.count} |`,
			`| Queue removals | ${removals.merged} landed, ${removals.folded} merged into a stack branch, ${removals.evicted} evicted, ${removals.dequeued} removed by a person |`,
			`| Open stacks | ${stacks.count}${stacks.deepest ? `; deepest #${stacks.deepest.bottom}: ${stacks.deepest.layers} layers, oldest layer #${stacks.deepest.oldestLayer} ${stacks.deepest.oldestLayerAgeHours} h` : ""} |`,
			`| Workflow runs | ${ci.runs}, ${ci.stackLayerRuns} on stack layers (base not main) |`,
			`| Cancelled runs by event | ${byEvent(ci.cancelledByEvent)} |`,
			`| Skipped runs by event | ${byEvent(ci.skippedByEvent)} |`,
		);
	}
	lines.push("", "| Signal | State | Summary |", "| --- | --- | --- |");
	for (const signal of MERGE_FLOW_SIGNALS) {
		const result = report.signals[signal];
		lines.push(
			`| ${signal} ${MERGE_FLOW_SIGNAL_NAMES[signal]} | ${result.state} | ${result.summary} |`,
		);
	}
	return `${lines.join("\n")}\n`;
}

export function issuePrefix(signal: MergeFlowSignal): string {
	return `[ci-health] ${signal}:`;
}

export function issueTitle(
	signal: MergeFlowSignal,
	result: SignalResult,
): string {
	return `${issuePrefix(signal)} ${result.summary}`.slice(0, 250);
}

export function issueBody(
	signal: MergeFlowSignal,
	report: MergeFlowReport,
	runUrl: string,
): string {
	const result = report.signals[signal];
	return [
		`**${signal} ${MERGE_FLOW_SIGNAL_NAMES[signal]}**: ${result.summary}`,
		"",
		`Window ${report.windowStart} to ${report.windowEnd}, updated ${report.generatedAt}.${runUrl ? ` Monitor run: ${runUrl}` : ""}`,
		...(result.evidence.length > 0
			? ["", ...result.evidence.map((line) => `- ${line}`)]
			: []),
		"",
		"See docs/ci/health-monitor.md (merge flow) for what this signal means and what to do.",
	].join("\n");
}

export function encodeRecorded(recorded: Recorded): Buffer {
	return gzipSync(`${JSON.stringify(recorded, null, 1)}\n`);
}

export function decodeRecorded(bytes: Buffer): Recorded {
	return JSON.parse(gunzipSync(bytes).toString("utf8")) as Recorded;
}

export function parseThresholds(value: JsonValue | undefined): Thresholds {
	const record = asObject(value);
	const field = (name: keyof Thresholds): number => {
		const number = asNumber(record?.[name]);
		if (number === undefined)
			throw new Error(`merge-flow thresholds lack ${name}`);
		return number;
	};
	return {
		windowHours: field("windowHours"),
		minIntervalMinutes: field("minIntervalMinutes"),
		slowGapMinutes: field("slowGapMinutes"),
		maxLandingGapMinutes: field("maxLandingGapMinutes"),
		maxStackLayers: field("maxStackLayers"),
		maxStackAgeHours: field("maxStackAgeHours"),
		maxQueueDwellP90Minutes: field("maxQueueDwellP90Minutes"),
		maxRequests: field("maxRequests"),
	};
}

export function exportThresholds(
	cueBinary: string,
	cueFile: string = THRESHOLDS_CUE,
): Thresholds {
	const text = execFileSync(
		cueBinary,
		["export", cueFile, "-e", "thresholds", "--out", "json"],
		{ encoding: "utf8", stdio: ["ignore", "pipe", "pipe"] },
	);
	return parseThresholds(parseJson(text));
}

function within(iso: string | undefined, start: string, end: string): boolean {
	return iso !== undefined && ms(iso) >= ms(start) && ms(iso) <= ms(end);
}

export function parseLanded(
	page: JsonValue | undefined,
	start: string,
	end: string,
): MergedPull[] {
	return asList(page).flatMap((entry) => {
		const pull = asObject(entry);
		const number = asNumber(pull?.number);
		const createdAt = asText(pull?.created_at);
		const mergedAt = asText(pull?.merged_at);
		if (
			number === undefined ||
			createdAt === undefined ||
			mergedAt === undefined ||
			!within(mergedAt, start, end)
		)
			return [];
		return [{ number, createdAt, mergedAt }];
	});
}

export function parseOpen(
	page: JsonValue | undefined,
	repository: string,
): OpenPull[] {
	return asList(page).flatMap((entry) => {
		const pull = asObject(entry);
		const number = asNumber(pull?.number);
		const base = asText(asObject(pull?.base)?.ref);
		const head = asObject(pull?.head);
		const headRef = asText(head?.ref);
		const createdAt = asText(pull?.created_at);
		if (
			number === undefined ||
			base === undefined ||
			headRef === undefined ||
			createdAt === undefined
		)
			return [];
		const sameRepository =
			asText(asObject(head?.repo)?.full_name)?.toLowerCase() ===
			repository.toLowerCase();
		return [
			{
				number,
				base,
				head: sameRepository ? headRef : `${number}:${headRef}`,
				draft: pull?.draft === true,
				createdAt,
			},
		];
	});
}

export function landingTimes(
	events: readonly JsonValue[],
	mergedAt: string,
): LandingTimes {
	let readyAt: string | null = null;
	let queuedAt: string | null = null;
	for (const entry of events) {
		const event = asObject(entry);
		const at = asText(event?.created_at);
		if (at === undefined || ms(at) > ms(mergedAt)) continue;
		const kind = asText(event?.event);
		if (kind === "ready_for_review" && readyAt === null) readyAt = at;
		if (
			kind === "added_to_merge_queue" &&
			(queuedAt === null || ms(at) > ms(queuedAt))
		)
			queuedAt = at;
	}
	return { readyAt, queuedAt };
}

export function parseRemovals(
	page: JsonValue | undefined,
	start: string,
	end: string,
): QueueRemoval[] {
	return asList(page).flatMap((entry) => {
		const event = asObject(entry);
		const at = asText(event?.created_at);
		const issue = asObject(event?.issue);
		const number = asNumber(issue?.number);
		if (
			asText(event?.event) !== "removed_from_merge_queue" ||
			number === undefined ||
			!within(at, start, end) ||
			at === undefined
		)
			return [];
		return [
			{
				number,
				at,
				byBot: asText(asObject(event?.actor)?.type) === "Bot",
				mergedAt: asText(asObject(issue?.pull_request)?.merged_at) ?? null,
			},
		];
	});
}

export function parseRunRecords(page: JsonValue | undefined): RunRecord[] {
	return asList(asObject(page)?.workflow_runs).flatMap((entry) => {
		const run = asObject(entry);
		const event = asText(run?.event);
		if (event === undefined) return [];
		return [
			{
				event,
				conclusion: asText(run?.conclusion) ?? asText(run?.status) ?? "",
				baseRefs: asList(run?.pull_requests).flatMap((pull) => {
					const ref = asText(asObject(asObject(pull)?.base)?.ref);
					return ref === undefined ? [] : [ref];
				}),
			},
		];
	});
}

type Budget = Readonly<{ left: () => boolean }>;

async function readLanded(
	http: Http,
	repository: string,
	start: string,
	end: string,
	budget: Budget,
): Promise<Readonly<{ landed: LandedPull[]; truncated: boolean }>> {
	const merged: MergedPull[] = [];
	let truncated = true;
	for (let page = 1; budget.left(); page++) {
		const document = await http.github(
			`/repos/${repository}/pulls?state=closed&base=${MAIN_BRANCH}&sort=updated&direction=desc&per_page=${PAGE_SIZE}&page=${page}`,
		);
		const rows = asList(document);
		merged.push(...parseLanded(document, start, end));
		const oldest = asText(asObject(rows.at(-1))?.updated_at);
		if (rows.length < PAGE_SIZE || (oldest && ms(oldest) < ms(start))) {
			truncated = false;
			break;
		}
	}
	const landed: LandedPull[] = [];
	let cursor = 0;
	await Promise.all(
		Array.from({ length: EVENT_READ_CONCURRENCY }, async () => {
			for (;;) {
				const pull = merged[cursor++];
				if (!pull) return;
				if (!budget.left()) {
					truncated = true;
					landed.push({ ...pull, readyAt: null, queuedAt: null });
					continue;
				}
				const events = asList(
					await http.github(
						`/repos/${repository}/issues/${pull.number}/events?per_page=${PAGE_SIZE}`,
					),
				);
				landed.push({ ...pull, ...landingTimes(events, pull.mergedAt) });
			}
		}),
	);
	return {
		landed: landed.sort((left, right) => left.number - right.number),
		truncated,
	};
}

async function readOpen(
	http: Http,
	repository: string,
	budget: Budget,
): Promise<Readonly<{ open: OpenPull[]; truncated: boolean }>> {
	const open: OpenPull[] = [];
	for (let page = 1; budget.left(); page++) {
		const document = await http.github(
			`/repos/${repository}/pulls?state=open&per_page=${PAGE_SIZE}&page=${page}`,
		);
		open.push(...parseOpen(document, repository));
		if (asList(document).length < PAGE_SIZE) return { open, truncated: false };
	}
	return { open, truncated: true };
}

async function readRemovals(
	http: Http,
	repository: string,
	start: string,
	end: string,
	budget: Budget,
): Promise<Readonly<{ removals: QueueRemoval[]; truncated: boolean }>> {
	const removals: QueueRemoval[] = [];
	for (let page = 1; page <= MAX_EVENT_PAGES && budget.left(); page++) {
		const document = await http.github(
			`/repos/${repository}/issues/events?per_page=${PAGE_SIZE}&page=${page}`,
		);
		const rows = asList(document);
		removals.push(...parseRemovals(document, start, end));
		const oldest = asText(asObject(rows.at(-1))?.created_at);
		if (rows.length < PAGE_SIZE || (oldest && ms(oldest) < ms(start)))
			return { removals, truncated: false };
	}
	return { removals, truncated: true };
}

async function readRuns(
	http: Http,
	repository: string,
	start: string,
	end: string,
	budget: Budget,
): Promise<Readonly<{ runs: RunRecord[]; truncated: boolean }>> {
	const runs: RunRecord[] = [];
	let truncated = false;
	for (
		let sliceStart = ms(start);
		sliceStart < ms(end);
		sliceStart += HOUR_MS
	) {
		const from = new Date(sliceStart).toISOString();
		const to = new Date(
			Math.min(sliceStart + HOUR_MS - 1000, ms(end)),
		).toISOString();
		let complete = false;
		for (
			let page = 1;
			page <= MAX_RUN_PAGES_PER_SLICE && budget.left();
			page++
		) {
			const document = await http.github(
				`/repos/${repository}/actions/runs?created=${from}..${to}&per_page=${PAGE_SIZE}&page=${page}`,
			);
			const records = parseRunRecords(document);
			runs.push(...records);
			if (records.length < PAGE_SIZE) {
				complete = true;
				break;
			}
		}
		if (!complete) truncated = true;
	}
	return { runs, truncated };
}

export async function readRecorded(
	http: Http,
	repository: string,
	start: string,
	end: string,
	maxRequests: number,
): Promise<Recorded> {
	const budget: Budget = { left: () => http.requests() < maxRequests };
	const open = await readOpen(http, repository, budget);
	const landed = await readLanded(http, repository, start, end, budget);
	const removals = await readRemovals(http, repository, start, end, budget);
	const runs = await readRuns(http, repository, start, end, budget);
	return {
		repository,
		windowStart: start,
		windowEnd: end,
		landed: landed.landed,
		open: open.open,
		removals: removals.removals,
		runs: runs.runs,
		truncated:
			open.truncated ||
			landed.truncated ||
			removals.truncated ||
			runs.truncated,
	};
}

export async function lastReportAt(
	http: Http,
	repository: string,
): Promise<string | undefined> {
	const page = await http.github(
		`/repos/${repository}/actions/artifacts?name=${ARTIFACT_NAME}&per_page=1`,
	);
	return asText(asObject(asList(asObject(page)?.artifacts)[0])?.created_at);
}

export type IssueOptions = Readonly<{ assignee: string; runUrl: string }>;

export async function syncIssues(
	http: Http,
	repository: string,
	report: MergeFlowReport,
	options: IssueOptions,
): Promise<string[]> {
	const open = asList(
		await http.github(
			`/repos/${repository}/issues?labels=${ISSUE_LABEL}&state=open&per_page=100`,
		),
	).flatMap((entry) => {
		const issue = asObject(entry);
		const number = asNumber(issue?.number);
		if (number === undefined || issue?.pull_request !== undefined) return [];
		return [{ number, title: asText(issue?.title) ?? "" }];
	});
	const done: string[] = [];
	for (const signal of MERGE_FLOW_SIGNALS) {
		const result = report.signals[signal];
		const existing = open.find((issue) =>
			issue.title.startsWith(issuePrefix(signal)),
		);
		if (result.state === "clear" && existing) {
			await http.github(
				`/repos/${repository}/issues/${existing.number}/comments`,
				{
					method: "POST",
					body: JSON.stringify({
						body: `Cleared: ${result.summary}.${options.runUrl ? ` Monitor run: ${options.runUrl}` : ""}`,
					}),
				},
			);
			await http.github(`/repos/${repository}/issues/${existing.number}`, {
				method: "PATCH",
				body: JSON.stringify({ state: "closed", state_reason: "completed" }),
			});
			done.push(`${signal}: closed #${existing.number}`);
			continue;
		}
		if (result.state !== "breach") continue;
		const body = issueBody(signal, report, options.runUrl);
		const title = issueTitle(signal, result);
		if (existing) {
			await http.github(`/repos/${repository}/issues/${existing.number}`, {
				method: "PATCH",
				body: JSON.stringify({ title, body }),
			});
			done.push(`${signal}: updated #${existing.number}`);
			continue;
		}
		const issue = { title, body, labels: [ISSUE_LABEL] };
		let created: JsonValue | undefined;
		try {
			created = await http.github(`/repos/${repository}/issues`, {
				method: "POST",
				body: JSON.stringify(
					options.assignee
						? { ...issue, assignees: [options.assignee] }
						: issue,
				),
			});
		} catch (error) {
			if (
				!options.assignee ||
				!(error instanceof Error ? error.message : String(error)).includes(
					" 422 ",
				)
			)
				throw error;
			created = await http.github(`/repos/${repository}/issues`, {
				method: "POST",
				body: JSON.stringify(issue),
			});
		}
		done.push(
			`${signal}: opened #${asNumber(asObject(created)?.number) ?? "?"}`,
		);
	}
	return done;
}

function repositoryFrom(env: NodeJS.ProcessEnv): string {
	if (env.GITHUB_REPOSITORY) return env.GITHUB_REPOSITORY;
	const url = execFileSync("git", ["remote", "get-url", "origin"], {
		encoding: "utf8",
	}).trim();
	const match = /github\.com[:/]([^/]+\/[^/]+?)(?:\.git)?$/.exec(url);
	if (!match?.[1]) throw new Error("set GITHUB_REPOSITORY (owner/name)");
	return match[1];
}

const execFileAsync = promisify(execFile);

export function ghCliHttp(): Http {
	let count = 0;
	return {
		token: "",
		requests: () => count,
		raw: () => Promise.reject(new Error("gh api transport reads no raw URLs")),
		async github(path, request) {
			count += 1;
			const args = ["api", "-X", request?.method ?? "GET", path.slice(1)];
			const child = execFileAsync(
				"gh",
				request ? [...args, "--input", "-"] : args,
				{
					encoding: "utf8",
					maxBuffer: 64 * 1024 * 1024,
				},
			);
			if (request) child.child.stdin?.end(request.body);
			const { stdout } = await child;
			return parseJson(stdout);
		},
	};
}

function option(argv: readonly string[], name: string): string | undefined {
	const index = argv.indexOf(name);
	return index >= 0 ? argv[index + 1] : undefined;
}

const NOT_COMPUTED: SignalResult = {
	state: "unknown",
	summary: "not computed",
	evidence: [],
};

export type MainIo = Readonly<{
	fetch: typeof fetch;
	now: () => number;
	log: (line: string) => void;
	thresholds: () => Thresholds;
}>;

const defaultIo = (env: NodeJS.ProcessEnv): MainIo => ({
	fetch,
	now: Date.now,
	log: (line) => console.log(line),
	thresholds: () => exportThresholds(env.HOBO_CUE_BIN || "cue"),
});

export async function main(
	argv: readonly string[] = process.argv.slice(2),
	env: NodeJS.ProcessEnv = process.env,
	io: MainIo = defaultIo(env),
): Promise<number> {
	const nowMs = io.now();
	const generatedAt = new Date(nowMs).toISOString();
	const dryRun =
		argv.includes("--dry-run") || env.MERGE_FLOW_DRY_RUN === "true";
	const thresholds = io.thresholds();
	const replay = option(argv, "--replay");
	const record = option(argv, "--record");
	const repository = replay ? "" : repositoryFrom(env);
	const http =
		env.GITHUB_TOKEN || replay
			? createHttp({
					token: env.GITHUB_TOKEN || "",
					apiUrl: env.GITHUB_API_URL || "https://api.github.com",
					fetch: io.fetch,
				})
			: ghCliHttp();
	const windowStart = new Date(
		nowMs - thresholds.windowHours * HOUR_MS,
	).toISOString();
	let report: MergeFlowReport;
	try {
		if (
			!replay &&
			!dryRun &&
			env.GITHUB_EVENT_NAME === "workflow_run" &&
			thresholds.minIntervalMinutes > 0
		) {
			const last = await lastReportAt(http, repository);
			if (
				last &&
				nowMs - ms(last) < thresholds.minIntervalMinutes * MINUTE_MS
			) {
				io.log(
					`merge flow measured at ${last}, less than ${thresholds.minIntervalMinutes} min ago; skipped`,
				);
				return 0;
			}
		}
		const recorded = replay
			? decodeRecorded(readFileSync(replay))
			: await readRecorded(
					http,
					repository,
					windowStart,
					generatedAt,
					thresholds.maxRequests,
				);
		if (record) writeFileSync(record, encodeRecorded(recorded));
		report = evaluate(recorded, {
			thresholds,
			generatedAt,
			requests: http.requests(),
			dryRun: dryRun || replay !== undefined,
		});
	} catch (error) {
		report = {
			v: 1,
			repository,
			windowStart,
			windowEnd: generatedAt,
			generatedAt,
			dryRun,
			outcome: "failed",
			failure:
				error instanceof RateLimited
					? `rate limited: ${error.message}`
					: error instanceof Error
						? error.message
						: String(error),
			truncated: false,
			requests: http.requests(),
			thresholds,
			signals: { M1: NOT_COMPUTED, M2: NOT_COMPUTED, M3: NOT_COMPUTED },
		};
	}
	const markdown = renderReport(report);
	io.log(markdown);
	writeFileSync(
		env.MERGE_FLOW_REPORT_PATH || REPORT_FILE,
		`${JSON.stringify(report, null, 2)}\n`,
	);
	if (env.GITHUB_STEP_SUMMARY)
		appendFileSync(env.GITHUB_STEP_SUMMARY, markdown);
	if (report.outcome === "failed") return 2;
	if (report.dryRun) {
		io.log("dry run: no issue written");
		return 0;
	}
	const runUrl =
		env.GITHUB_RUN_ID && env.GITHUB_SERVER_URL
			? `${env.GITHUB_SERVER_URL}/${repository}/actions/runs/${env.GITHUB_RUN_ID}`
			: "";
	try {
		for (const line of await syncIssues(http, repository, report, {
			assignee: env.CI_HEALTH_ASSIGNEE ?? "",
			runUrl,
		}))
			io.log(line);
	} catch (error) {
		io.log(
			`could not sync issues: ${error instanceof Error ? error.message : String(error)}`,
		);
		return 2;
	}
	return report.outcome === "breach" ? 1 : 0;
}

const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href)
	process.exitCode = await main();
