// SSE `/v1/cd/stream` (WP12): every fact @hobo/cd appends — Freight,
// pipelines, promotions, reconcile status, inventory, placement, fan-out,
// failover, policy and compliance — tailed from the journal by position.
//
// Each frame is `id: <position>` / `event: <event type>` / `data: <JSON>`.
// A client resumes with `Last-Event-ID` (or `?after=` where headers cannot be
// set): frames start strictly after that position, so nothing is skipped or
// repeated. Heartbeat comments keep proxies open; the response ends with
// `event: end` at the long-poll bound (55 s by default) and EventSource
// reconnects with the last id. A journal failure ends with `event: error`.
import type {
	DurableEventStore,
	EventPosition,
	PositionedEvent,
	ReadAllOptions,
} from "@hobo/core";
import { CD_DEFAULTS } from "../events.js";
import { abortableSleep } from "../reconcile/backoff.js";
import { serviceReason } from "./errors.js";
import { encode, stringify, type WireValue } from "./wire.js";

/** Every @hobo/cd stream id starts with this prefix (CD_STREAMS). */
const CD_STREAM_PREFIX = "cd-";

export type ReleaseStream = Readonly<{
	project(e: PositionedEvent): WireValue;
	compacted(position: EventPosition | undefined): Promise<boolean>;
}>;

export type StreamOptions = Readonly<{
	store: Pick<DurableEventStore, "readAll">;
	tenant: string;
	after: EventPosition | undefined;
	types: ReadonlySet<string> | undefined;
	signal: AbortSignal;
	pollMs: number;
	heartbeatMs: number;
	maxMs: number;
	batch: number;
	releases?: ReleaseStream | undefined;
	onFrames?: (count: number) => void;
}>;

function restricted(e: PositionedEvent) {
	return (
		/^(release|installation)\./u.test(e.event.type) ||
		/^cd-(release|operation|installation|yard)-/u.test(e.event.streamId)
	);
}

export function frameOf(e: PositionedEvent, projection?: WireValue): string {
	const position = e.position.toString();
	const data = {
		position,
		streamId:
			projection !== undefined && !e.event.type.startsWith("release.")
				? "cd-yard-history"
				: e.event.streamId,
		type: e.event.type,
		ts: e.event.ts,
		// SAFETY: @hobo/cd appends only JSON (and 64-bit integer) event bodies.
		data:
			projection !== undefined || restricted(e)
				? projection
				: (e.event.data as WireValue),
	};
	return `id: ${position}\nevent: ${e.event.type}\ndata: ${stringify(data)}\n\n`;
}

export async function* cdEventStream(
	o: StreamOptions,
): AsyncIterable<Uint8Array> {
	let cursor = o.after;
	let sentPosition = o.after;
	const startedAt = Date.now();
	let lastBeat = startedAt;
	yield encode(`retry: ${CD_DEFAULTS.serviceTickMs}\n: hobo cd stream\n\n`);
	try {
		while (!o.signal.aborted) {
			if (await o.releases?.compacted(cursor)) {
				yield encode(
					`event: gap\ndata: ${stringify({ code: "cursor-compacted", refresh: "/v1/cd/releases?limit=50" })}\n\n`,
				);
				return;
			}
			let sent = 0;
			let read = 0;
			const page: ReadAllOptions =
				cursor === undefined
					? { limit: o.batch, tenant: o.tenant }
					: { after: cursor, limit: o.batch, tenant: o.tenant };
			for await (const e of o.store.readAll(page)) {
				read += 1;
				if (cursor !== undefined && e.position <= cursor)
					throw new Error("Non-monotonic journal");
				cursor = e.position;
				if (e.event.tenant !== o.tenant) continue;
				const projection = o.releases?.project(e);
				if (o.releases ? !projection : restricted(e)) continue;
				if (!e.event.streamId.startsWith(CD_STREAM_PREFIX)) continue;
				if (o.types && !o.types.has(e.event.type)) continue;
				sent += 1;
				sentPosition = e.position;
				yield encode(frameOf(e, projection));
				if (o.signal.aborted) return;
			}
			if (sent > 0) o.onFrames?.(sent);
			if (read >= o.batch) continue;
			const now = Date.now();
			if (now - startedAt >= o.maxMs) break;
			if (now - lastBeat >= o.heartbeatMs) {
				lastBeat = now;
				yield encode(": heartbeat\n\n");
			}
			await abortableSleep(
				Math.min(o.pollMs, Math.max(1, o.maxMs - (now - startedAt))),
				o.signal,
			);
		}
		if (o.signal.aborted) return;
		yield encode(
			`event: end\ndata: ${stringify({ reason: "long-poll", lastEventId: (o.releases ? sentPosition : cursor)?.toString() ?? null })}\n\n`,
		);
	} catch {
		// The journal is the only thing this generator reads, so any failure is a store failure.
		const reason = serviceReason(
			"store-unavailable",
			"The CD journal is unavailable.",
			"stream",
		);
		yield encode(
			`event: error\ndata: ${stringify({ code: reason.code, message: reason.message, remediation: reason.remediation, lastEventId: (o.releases ? sentPosition : cursor)?.toString() ?? null })}\n\n`,
		);
	}
}

export const STREAM_DEFAULTS = Object.freeze({
	pollMs: CD_DEFAULTS.serviceTickMs,
	heartbeatMs: CD_DEFAULTS.feedHeartbeatMs,
	maxMs: CD_DEFAULTS.feedLongPollMs,
	batch: 256,
});
