import { createHash } from "node:crypto";
import { isJsonString } from "@hobo-labs/core/json-value";
import {
	parseObservationBatch,
	parseObservationRow,
} from "./_generated/cue/mcp_observations/parse.js";
import type {
	ObservationRow,
	ObservationSource,
} from "./_generated/cue/mcp_observations/types.js";
import type {
	ObservationProjection,
	ObservationProjections,
} from "./observations.js";

type Window = { fromMs: number; toMs: number };
type Request = Parameters<ObservationProjection>[0];
type Target = Pick<
	Request,
	"tenant" | "subject" | "cwd" | "camp" | "grantVersion"
>;
export type SignalReader = (
	request: Request & Window,
) => ReturnType<ObservationProjection>;
type Event = {
	seq: number;
	atMs: number;
	traceId: string;
	spanId: string;
	parent?: string;
	service: string;
	durationMs?: number;
	severity: NonNullable<ObservationRow["severity"]>;
};
export type SignalSearch = (
	query: Window & { after: number; traceId?: string },
	ctx: Pick<Request, "tenant" | "subject" | "signal"> & { now: () => number },
) =>
	| { status: "denied" | "invalid" }
	| {
			status: "sampled" | "unknown";
			truncated: boolean;
			more: boolean;
			rows: readonly Event[];
			evidence: string;
	  };
const summaries = [
	"monitoring-health",
	"monitoring-incidents",
	"monitoring-releases",
	"monitoring-application",
	"monitoring-provider",
	"monitoring-slo",
	"monitoring-metrics",
	"monitoring-compare",
	"monitoring-alerts",
] as const satisfies readonly ObservationSource[];
const details = [
	"monitoring-logs",
	"monitoring-traces",
	"monitoring-trace-detail",
	"monitoring-dependencies",
] as const satisfies readonly ObservationSource[];
type Summary = (typeof summaries)[number];
type Detail = (typeof details)[number];
type Options = Target &
	Window & {
		now: () => number;
		readers?: Partial<Record<Summary, SignalReader>>;
		investigation?: { search: SignalSearch; traceId?: string };
	};

function ensure(valid: boolean): asserts valid {
	if (!valid) throw new Error("Signal unavailable");
}

const applicationMetrics = [
	"errors",
	"latency",
	"saturation",
	"dependency",
	"business",
];
const providerMetrics = ["health", "network", "capacity", "routing"];

function verifySummary(name: Summary, row: ObservationRow) {
	ensure(!row.traceRef && !row.spanRef && !row.parentRef && !row.severity);
	if (row.metric && name === "monitoring-provider")
		ensure(providerMetrics.includes(row.metric));
	if (row.metric && name === "monitoring-application")
		ensure(applicationMetrics.includes(row.metric));
	if (row.baselineRef)
		ensure(
			row.revisionRef !== undefined && row.revisionRef !== row.baselineRef,
		);
	ensure(row.state !== "denied" && row.state !== "allowed");
	ensure((row.unit === undefined) === (row.amount === undefined));
	ensure((row.baseline !== undefined) === (name === "monitoring-compare"));
	if (name === "monitoring-metrics" || name === "monitoring-compare")
		ensure(row.amount !== undefined);
	if (
		name === "monitoring-slo" &&
		(row.state !== "unknown" || row.amount !== undefined)
	)
		ensure(row.amount !== undefined && row.amount <= 1 && row.unit === "1");
}

function ref(...parts: (string | number | null)[]) {
	return createHash("sha256").update(JSON.stringify(parts)).digest("hex");
}
function project(event: Event, scope: string, page: string): ObservationRow {
	const { seq, atMs, traceId, spanId, parent, service, durationMs, severity } =
		event;
	const traceRef = ref(scope, "trace", traceId);
	return {
		seq,
		observedAtMs: atMs,
		state:
			severity === "error"
				? "unhealthy"
				: severity === "warn"
					? "pending"
					: "unknown",
		evidence: ref(
			scope,
			page,
			seq,
			atMs,
			traceId,
			spanId,
			parent ?? null,
			service,
			durationMs ?? null,
			severity,
		),
		severity,
		traceRef,
		spanRef: ref(traceRef, spanId),
		serviceRef: ref(scope, "service", service),
		...(parent ? { parentRef: ref(traceRef, parent) } : undefined),
		...(durationMs === undefined
			? undefined
			: { amount: durationMs, unit: "ms" }),
	};
}

function investigate(
	source: Detail,
	request: Request & Window,
	search: SignalSearch,
	now: () => number,
	traceId?: string,
) {
	const { fromMs, toMs, tenant, subject, cwd, camp, signal, limit } = request;
	const scope = ref(tenant, cwd, camp);
	const rows: ObservationRow[] = [];
	let after = request.after;
	for (let i = 0; i < 16; i++) {
		signal.throwIfAborted();
		const page = search(
			{ fromMs, toMs, after, ...(traceId ? { traceId } : undefined) },
			{ tenant, subject, signal, now },
		);
		ensure(page.status === "sampled" || page.status === "unknown");
		ensure(page.truncated === false && /^[a-f0-9]{64}$/.test(page.evidence));
		ensure(
			page.rows.length <= 16 &&
				(page.status === "sampled") === page.rows.length > 0,
		);
		ensure(page.more === false || (page.more === true && page.rows.length > 0));
		for (const event of page.rows) {
			const { seq, atMs, durationMs, parent } = event;
			ensure(
				Number.isSafeInteger(seq) &&
					seq > after &&
					Number.isSafeInteger(atMs) &&
					atMs >= fromMs &&
					atMs <= toMs,
			);
			ensure(!traceId || event.traceId === traceId);
			ensure(
				isJsonString(event.traceId) &&
					isJsonString(event.spanId) &&
					/^(?!0+$)[a-f0-9]{32}$/.test(event.traceId) &&
					/^(?!0+$)[a-f0-9]{16}$/.test(event.spanId),
			);
			ensure(
				parent === undefined ||
					(isJsonString(parent) && /^(?!0+$)[a-f0-9]{16}$/.test(parent)),
			);
			ensure(
				isJsonString(event.service) &&
					/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(event.service),
			);
			ensure(["info", "warn", "error"].includes(event.severity));
			ensure(
				durationMs === undefined ||
					(Number.isSafeInteger(durationMs) &&
						durationMs >= 0 &&
						durationMs <= 900000),
			);
			after = seq;
			if ((source === "monitoring-logs") !== (durationMs === undefined))
				continue;
			if (source === "monitoring-dependencies" && !parent) continue;
			if (rows.length === limit) return { rows, more: true };
			rows.push(project(event, scope, page.evidence));
		}
		if (!page.more) return { rows, more: false };
	}
	throw new Error("Signal cardinality exceeded");
}

export function createSignalProjections(
	options: Options,
): ObservationProjections {
	const { tenant, subject, cwd, camp, grantVersion, fromMs, toMs, now } =
		options;
	ensure(
		[tenant, subject, cwd, camp, grantVersion].every(
			(value) => value.trim().length > 0,
		),
	);
	ensure(
		Number.isSafeInteger(fromMs) &&
			Number.isSafeInteger(toMs) &&
			fromMs >= 0 &&
			fromMs < toMs &&
			toMs - fromMs <= 300000,
	);
	function fresh(signal: AbortSignal) {
		signal.throwIfAborted();
		const clock = now();
		ensure(
			Number.isSafeInteger(clock) && clock >= toMs && clock - toMs <= 60000,
		);
	}
	const projections: ObservationProjections = {};
	function install(
		source: Summary | Detail,
		read: SignalReader,
		verify?: (row: ObservationRow) => void,
	) {
		projections[source] = async (request) => {
			ensure(
				request.tenant === tenant &&
					request.subject === subject &&
					request.cwd === cwd &&
					request.camp === camp &&
					request.grantVersion === grantVersion,
			);
			fresh(request.signal);
			const result = await read({ ...request, fromMs, toMs });
			ensure(Array.isArray(result.rows) && result.rows.length <= request.limit);
			const batch = parseObservationBatch(result);
			fresh(request.signal);
			const { rows, more } = batch;
			ensure(
				rows !== undefined &&
					rows.length <= request.limit &&
					(!more || rows.length > 0),
			);
			let after = request.after;
			for (const row of rows) {
				ensure(
					row.seq > after &&
						row.observedAtMs >= fromMs &&
						row.observedAtMs <= toMs,
				);
				verify?.(row);
				after = row.seq;
			}
			return { rows, more };
		};
	}
	for (const source of summaries) {
		const read = options.readers?.[source];
		if (read) install(source, read, (row) => verifySummary(source, row));
	}
	if (options.investigation) {
		const { search, traceId } = options.investigation;
		ensure(traceId === undefined || /^(?!0+$)[a-f0-9]{32}$/.test(traceId));
		for (const source of details) {
			const detail = source === "monitoring-trace-detail";
			if (detail && !traceId) continue;
			install(source, async (request) =>
				investigate(source, request, search, now, detail ? traceId : undefined),
			);
		}
	}
	return Object.freeze(projections);
}

type Attributes = Readonly<Record<string, string | number | boolean>>;
type Comparison =
	| {
			status: "denied" | "unknown" | "stale" | "insufficient";
	  }
	| (Window & {
			status: "observed";
			name: string;
			unit: string | undefined;
			baseline: Attributes;
			candidate: Attributes;
			pairs: readonly {
				atMs: number;
				baseline: number;
				candidate: number;
				baselineTraffic: number;
				candidateTraffic: number;
			}[];
	  });

export function releaseComparisonReader(options: {
	project: string;
	service: string;
	environment: string;
	compare: (context: { tenant: string; now: () => number }) => Comparison;
}): SignalReader {
	const { project, service, environment, compare } = options;
	return async ({ fromMs, toMs, tenant, camp, cwd, signal, after }) => {
		signal.throwIfAborted();
		const result = compare({ tenant, now: () => toMs });
		ensure(
			result.status === "observed" &&
				result.fromMs === fromMs &&
				result.toMs === toMs &&
				toMs - fromMs === 300000 &&
				result.pairs.length === 5,
		);
		const { name, unit, baseline, candidate } = result;
		const [prefix, layer, metric, ...extra] = name.split(".");
		ensure(
			prefix === "hobo" &&
				!!metric &&
				!extra.length &&
				((layer === "application" && applicationMetrics.includes(metric)) ||
					(layer === "infrastructure" && providerMetrics.includes(metric)) ||
					(layer === "control" &&
						["deployment", "reconciliation"].includes(metric))) &&
				unit ===
					(["network", "latency", "reconciliation"].includes(metric)
						? "s"
						: "1"),
		);
		const scope = ref(tenant, cwd, camp);
		function identity(attributes: Attributes, cohort: string) {
			ensure(
				attributes["hobo.tenant.id"] === tenant &&
					attributes["hobo.camp.id"] === camp &&
					attributes["hobo.project.id"] === project &&
					attributes["service.name"] === service &&
					attributes["deployment.environment.name"] === environment &&
					attributes["hobo.observation.layer"] === layer &&
					attributes["hobo.cd.cohort"] === cohort,
			);
			const revision = attributes["hobo.cd.revision"];
			ensure(
				isJsonString(revision) &&
					/^[a-zA-Z0-9][a-zA-Z0-9_.:-]{0,127}$/.test(revision),
			);
			return ref(scope, project, service, environment, revision);
		}
		const baselineRef = identity(baseline, "baseline");
		const revisionRef = identity(candidate, "candidate");
		ensure(baselineRef !== revisionRef);
		const rows = result.pairs.map((point, index) => {
			const { atMs, baseline, candidate, baselineTraffic, candidateTraffic } =
				point;
			ensure(
				atMs === fromMs + (index + 1) * 60000 &&
					[baselineTraffic, candidateTraffic].every(
						(value) => Number.isSafeInteger(value) && value > 0,
					),
			);
			ensure(unit !== "1" || (baseline <= 1 && candidate <= 1));
			return parseObservationRow({
				seq: index + 1,
				observedAtMs: atMs,
				state: "unknown",
				unit,
				metric,
				baseline,
				amount: candidate,
				baselineRef,
				revisionRef,
				serviceRef: ref(scope, "service", service),
				evidence: ref(
					scope,
					name,
					unit,
					baselineRef,
					revisionRef,
					atMs,
					baseline,
					candidate,
					baselineTraffic,
					candidateTraffic,
				),
			});
		});
		return { rows: rows.filter((row) => row.seq > after), more: false };
	};
}
