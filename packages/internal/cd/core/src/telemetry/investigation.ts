import { createHash } from "node:crypto";
import type { CdContext, OtelSpan } from "../ports.js";
import { type ReleaseMonitorOptions, releaseResource } from "./observations.js";
import { promotionSpanId, promotionTraceId } from "./spans.js";

type Severity = "info" | "warn" | "error";
type TraceEvent = Pick<
	OtelSpan,
	"traceId" | "spanId" | "parentSpanId" | "startMs" | "endMs" | "status"
>;
type LogEvent = Pick<OtelSpan, "traceId" | "spanId" | "endMs"> &
	Readonly<{ severity: Severity }>;
type Row = Readonly<{
	seq: number;
	service: string;
	traceId: string;
	spanId: string;
	parent?: string;
	atMs: number;
	durationMs?: number;
	severity: Severity;
}>;
type Context = Pick<CdContext, "tenant" | "signal" | "now"> &
	Readonly<{ subject: string }>;
const retention = 900000;
function trace(value: string) {
	return /^[a-f0-9]{32}$/.test(value) && !/^0+$/.test(value);
}
function span(value: string) {
	return /^[a-f0-9]{16}$/.test(value) && !/^0+$/.test(value);
}
function severity(value: Severity) {
	return value === "info" || value === "warn" || value === "error";
}

export function createReleaseInvestigation(
	options: ReleaseMonitorOptions,
	subject: string,
	dependency: string,
) {
	const { tenant, project, environment, service, deployment } = options;
	if (
		!deployment ||
		!releaseResource(options, "candidate") ||
		!subject ||
		![service, dependency].every((value) =>
			/^[a-zA-Z0-9][a-zA-Z0-9_.-]{0,63}$/.test(value),
		) ||
		service === dependency
	)
		throw new RangeError("Invalid investigation scope");
	const { candidate, campId, region } = deployment;
	const { revision, promotionId } = candidate;
	const promotion = Object.freeze({
		traceId: promotionTraceId(promotionId),
		spanId: promotionSpanId(promotionId, campId),
	});
	let seq = 0;
	let discarded = false;
	let rows: Row[] = [];
	function trim(now: number) {
		const before = rows.length;
		rows = rows.filter((row) => row.atMs > now - retention);
		if (before !== rows.length) discarded = true;
	}
	function producer(source: string) {
		return function record(
			event: TraceEvent | LogEvent,
			ctx: Pick<CdContext, "tenant" | "now">,
		) {
			if (ctx.tenant !== tenant) return "denied";
			const now = ctx.now();
			const { traceId, spanId, endMs } = event;
			if (
				!Number.isSafeInteger(now) ||
				!Number.isSafeInteger(endMs) ||
				endMs < 0 ||
				now < endMs ||
				now - endMs > 30000
			)
				return "skew";
			if (!trace(traceId) || !span(spanId)) return "invalid";
			const common = { service: source, traceId, spanId, atMs: endMs };
			let row: Row;
			if ("startMs" in event) {
				const { startMs, parentSpanId, status } = event;
				if (
					!Number.isSafeInteger(startMs) ||
					startMs < 0 ||
					startMs > endMs ||
					endMs - startMs > retention ||
					(parentSpanId !== undefined && !span(parentSpanId))
				)
					return "invalid";
				row = {
					...common,
					seq: ++seq,
					durationMs: endMs - startMs,
					severity: status === "error" ? "error" : "info",
				};
				if (parentSpanId) row = { ...row, parent: parentSpanId };
			} else {
				if (!severity(event.severity)) return "invalid";
				row = { ...common, seq: ++seq, severity: event.severity };
			}
			trim(now);
			rows.push(Object.freeze(row));
			if (rows.length > 256) {
				rows.shift();
				discarded = true;
			}
			return "accepted";
		};
	}
	function search(
		query: Readonly<{
			fromMs: number;
			toMs: number;
			after: number;
			traceId?: string;
			service?: string;
			severity?: Severity;
		}>,
		ctx: Context,
	) {
		if (ctx.tenant !== tenant || ctx.subject !== subject || ctx.signal?.aborted)
			return { status: "denied" } as const;
		const now = ctx.now();
		const {
			fromMs,
			toMs,
			after,
			traceId,
			service: source,
			severity: level,
		} = query;
		if (
			![fromMs, toMs, after, now].every(Number.isSafeInteger) ||
			after < 0 ||
			fromMs < 0 ||
			toMs > now ||
			fromMs > toMs ||
			toMs - fromMs > 300000 ||
			(traceId !== undefined && !trace(traceId)) ||
			(source !== undefined && source !== service && source !== dependency) ||
			(level !== undefined && !severity(level))
		)
			return { status: "invalid" } as const;
		trim(now);
		const matches = rows.filter(
			(row) =>
				row.seq > after &&
				row.atMs >= fromMs &&
				row.atMs <= toMs &&
				(!source || row.service === source) &&
				(!traceId || row.traceId === traceId) &&
				(!level || row.severity === level),
		);
		const page = matches.slice(0, 16);
		const evidence = createHash("sha256")
			.update(
				JSON.stringify([
					tenant,
					project,
					environment,
					region,
					campId,
					revision,
					promotion,
					fromMs,
					toMs,
					page,
				]),
			)
			.digest("hex");
		return {
			status: page.length ? "sampled" : "unknown",
			truncated: discarded || fromMs <= now - retention,
			more: matches.length > page.length,
			rows: page,
			promotion,
			evidence,
		} as const;
	}
	return {
		application: producer(service),
		dependency: producer(dependency),
		search,
		clear() {
			rows = [];
			discarded = true;
		},
	};
}
