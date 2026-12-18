import { create } from "@bufbuild/protobuf";
import { stableDigest } from "@hobo/core";
import {
	checkInstallationClosedRecord,
	checkInstallationObservedRecord,
} from "../_generated/cue/installed/parse.js";
import type { InstallationReportRecord as Report } from "../_generated/cue/installed/types.js";
import {
	type InstallationClosedRecord,
	InstallationClosedRecordSchema,
	InstallationObservedRecordSchema,
	type InstallationReportRecord,
	InstallationReportRecordSchema,
	type InstallationWindowRecord,
} from "../_generated/installed_pb.js";
import { CD_EVENTS, CD_STREAMS } from "../events.js";
import { body, decode } from "../freight/journal.js";
import type { CdBase } from "../ports.js";
import {
	REQUEST_CANARY_DEFAULTS,
	type ReleaseHealthObservation,
} from "./release-health.js";

const METRICS = ["assigned", "available", "installed", "healthy"] as const;
type Metric = Report["metric"];
type Series = Map<string, InstallationReportRecord>;
export type InstallationProjection = {
	seq: number;
	series: Map<string, Series>;
	closed?: InstallationClosedRecord;
};

export type InstallationView = Readonly<{
	tenant: string;
	window: InstallationWindowRecord;
	state: "active" | "deleted" | "expired" | "stale";
	metrics: Readonly<Record<Metric, InstallationReportRecord | undefined>>;
	health: ReleaseHealthObservation | undefined;
}>;

export function instant(text: string) {
	const ms = Date.parse(text);
	return Number.isSafeInteger(ms) && new Date(ms).toISOString() === text
		? ms
		: Number.NaN;
}

export function validReport(
	report: InstallationReportRecord,
	window: InstallationWindowRecord,
	now: number,
) {
	const at = instant(report.observedAt);
	if (
		report.revision !== window.revision ||
		report.consent !== "granted" ||
		!Number.isSafeInteger(at) ||
		at > now ||
		at < instant(window.windowEnd) ||
		report.denominator < 1 ||
		report.numerator > report.denominator ||
		report.contributors < 1 ||
		report.contributors > report.denominator
	)
		return false;
	const device = report.metric === "installed" || report.metric === "healthy";
	if (report.unit !== (device ? "devices" : "assignments")) return false;
	return (
		report.source === "provider" ||
		(device &&
			report.source === "agent" &&
			report.contributors === 1 &&
			report.denominator === 1)
	);
}

export function acceptReport(
	state: InstallationProjection,
	id: string,
	report: InstallationReportRecord,
) {
	const series =
		state.series.get(report.metric) ??
		new Map<string, InstallationReportRecord>();
	const previous = series.get(id);
	if (previous) {
		if (previous.observedAt > report.observedAt) return "replay";
		if (previous.observedAt === report.observedAt)
			return stableDigest(body(InstallationReportRecordSchema, previous)) ===
				stableDigest(body(InstallationReportRecordSchema, report))
				? "replay"
				: "conflict";
	}
	const current = series.values().next().value;
	if (
		current &&
		(current.source !== report.source ||
			(report.source === "provider" && !previous))
	)
		return "conflict";
	series.set(id, report);
	state.series.set(report.metric, series);
	return "accepted";
}

function total(series: Series | undefined, threshold: number) {
	if (!series) return;
	let contributors = 0,
		numerator = 0,
		denominator = 0,
		latest: InstallationReportRecord | undefined;
	for (const report of series.values()) {
		if (!latest || latest.observedAt < report.observedAt) latest = report;
		contributors += report.contributors;
		denominator += report.denominator;
		numerator += report.numerator;
	}
	if (!latest || contributors < threshold) return;
	return create(InstallationReportRecordSchema, {
		metric: latest.metric,
		source: latest.source,
		unit: latest.unit,
		consent: latest.consent,
		revision: latest.revision,
		observedAt: latest.observedAt,
		contributors,
		numerator,
		denominator,
	});
}

export function visible(state: InstallationProjection, threshold: number) {
	return METRICS.flatMap((metric) => {
		const report = total(state.series.get(metric), threshold);
		return report ? [report] : [];
	});
}

export function project(
	tenant: string,
	window: InstallationWindowRecord,
	projection: InstallationProjection,
	threshold: number,
	now: number,
): InstallationView {
	const end = instant(window.windowEnd);
	const state =
		projection.closed?.reason === "deleted"
			? "deleted"
			: projection.closed
				? "expired"
				: now - end > REQUEST_CANARY_DEFAULTS.maxAgeMs
					? "stale"
					: "active";
	const read = (metric: Metric) =>
		state === "active"
			? total(projection.series.get(metric), threshold)
			: undefined;
	const healthy = read("healthy");
	return {
		tenant,
		window,
		state,
		metrics: {
			assigned: read("assigned"),
			available: read("available"),
			installed: read("installed"),
			healthy,
		},
		health: healthy
			? {
					tenant,
					revision: window.revision,
					targetId: window.targetId,
					stepId: window.stepId,
					source: healthy.source,
					observedAt: instant(healthy.observedAt),
					windowStart: instant(window.windowStart),
					windowEnd: end,
					numerator: healthy.numerator,
					denominator: healthy.denominator,
					evidence: "installed",
					unit: "devices",
				}
			: undefined,
	};
}

export async function replay(
	deps: CdBase,
	window: InstallationWindowRecord,
	windowRef: string,
) {
	const state: InstallationProjection = { seq: 0, series: new Map() };
	const stream = CD_STREAMS.installation(windowRef);
	for await (const event of deps.store.read(stream)) {
		if (
			event.streamId !== stream ||
			event.tenant !== deps.tenant ||
			event.seq !== state.seq + 1 ||
			state.closed ||
			event.v !== 1
		)
			return;
		if (
			event.type === CD_EVENTS.InstallationObserved &&
			checkInstallationObservedRecord(event.data).ok
		) {
			const entry = decode(InstallationObservedRecordSchema, event.data);
			if (
				!entry?.report ||
				entry.windowRef !== windowRef ||
				!validReport(entry.report, window, deps.now()) ||
				acceptReport(state, entry.scopedId, entry.report) !== "accepted"
			)
				return;
		} else if (
			event.type === CD_EVENTS.InstallationClosed &&
			checkInstallationClosedRecord(event.data).ok
		) {
			const record = decode(InstallationClosedRecordSchema, event.data);
			if (
				!record ||
				record.windowRef !== windowRef ||
				!Number.isSafeInteger(instant(record.closedAt))
			)
				return;
			state.closed = record;
			state.series.clear();
		} else return;
		state.seq = event.seq;
	}
	return state;
}
