import type { EventEnvelope } from "@hobo/core";
import { defineProjection, type Projection } from "@hobo/data-cqrs";

import { STATUS_PAGE_EVENTS, STATUS_SIGNAL_EVENTS } from "./events.js";
import {
	advanceIncidentState,
	advanceMaintenanceState,
	type ComponentStatus,
	type IncidentRecord,
	type IncidentState,
	isRecordValue,
	isStringValue,
	type JsonObject,
	type JsonValue,
	type MaintenanceRecord,
	type MaintenanceState,
	type Mutable,
	worstComponentStatus,
} from "./types.js";

export const STATUS_PAGE_PROJECTION = "status-page" as const;

export const HISTORY_DAY_LIMIT = 90;

export interface ComponentRow {
	readonly id: string;
	readonly label: string;
	readonly status: ComponentStatus;
	readonly lastSignalAt?: string;
	readonly attainment?: number;
	readonly target?: number;
	readonly history: ComponentHistory;
}

type HistoryEntry = {
	readonly worst: ComponentStatus;
	readonly samples: number;
};
type ComponentHistory = Readonly<Record<string, HistoryEntry>>;

export interface StatusPageRow {
	readonly scopeKey: string;
	readonly components: Readonly<Record<string, ComponentRow>>;
	readonly incidents: Readonly<Record<string, IncidentRecord>>;
	readonly pendingIncidentOpens?: Readonly<Record<string, true>>;
	readonly maintenances: Readonly<Record<string, MaintenanceRecord>>;
	readonly pendingMaintenanceStates?: Readonly<
		Record<string, MaintenanceState>
	>;
	readonly published?: {
		readonly at: string;
		readonly contentHash: `sha256:${string}`;
		readonly components: readonly string[];
	};
	readonly lastUnpublished?: {
		readonly at: string;
		readonly reason: string;
	};
	readonly lastEventAt: string;
	readonly lastSeq: number;
}

export interface StatusPageProjectionOptions {
	readonly scopeKey?: (event: EventEnvelope) => string;
}

function isFiniteNumber(value: JsonValue | undefined): value is number {
	return (
		Object.prototype.toString.call(value) === "[object Number]" &&
		Object(value) !== value &&
		Number.isFinite(value)
	);
}

function eventData(event: EventEnvelope): JsonObject | undefined {
	// SAFETY: EventEnvelope data is JSON at the event-store boundary.
	return isRecordValue(event.data as JsonValue)
		? (event.data as JsonObject)
		: undefined;
}

function isContentHash(
	value: JsonValue | undefined,
): value is `sha256:${string}` {
	return isStringValue(value) && value.startsWith("sha256:");
}

interface ValidSloData {
	readonly componentId: string;
	readonly componentLabel?: string;
	readonly attainment: number;
	readonly target: number;
	readonly measuredAt: string;
}

export function defaultScopeKey(event: EventEnvelope): string {
	const data = eventData(event);
	if (data && isStringValue(data.scopeKey) && data.scopeKey.length > 0) {
		return data.scopeKey;
	}
	if (isStringValue(event.project) && event.project.length > 0) {
		return `project:${event.project}`;
	}
	return `tenant:${event.tenant}`;
}

function emptyRow(scopeKey: string, event: EventEnvelope): StatusPageRow {
	return {
		scopeKey,
		components: {},
		incidents: {},
		maintenances: {},
		lastEventAt: event.ts,
		lastSeq: event.seq,
	};
}

function touch(
	row: StatusPageRow,
	event: EventEnvelope,
	patch: Partial<StatusPageRow>,
): StatusPageRow {
	const lastEventAt =
		Date.parse(event.ts) > Date.parse(row.lastEventAt)
			? event.ts
			: row.lastEventAt;
	return {
		...row,
		...patch,
		lastEventAt,
		lastSeq: Math.max(row.lastSeq, event.seq),
	};
}

function utcDate(ts: string): string | undefined {
	const parsed = Date.parse(ts);
	if (Number.isNaN(parsed)) return undefined;
	return new Date(parsed).toISOString().slice(0, 10);
}

export function statusFromAttainment(
	attainment: number,
	target: number,
): ComponentStatus {
	if (attainment >= target) return "operational";
	if (attainment >= target - 0.01) return "degraded";
	if (attainment >= target * 0.9) return "partial_outage";
	return "major_outage";
}

function boundedHistory(
	history: ComponentHistory,
	date: string,
	status: ComponentStatus,
) {
	const existing = history[date];
	const next = {
		...history,
		[date]: {
			worst: existing ? worstComponentStatus([existing.worst, status]) : status,
			samples: (existing?.samples ?? 0) + 1,
		},
	};
	const dates = Object.keys(next).sort();
	while (dates.length > HISTORY_DAY_LIMIT) {
		const oldest = dates.shift();
		if (oldest === undefined) break;
		delete next[oldest];
	}
	return next;
}

function isValidSlo(
	data: JsonObject | undefined,
): data is JsonObject & ValidSloData {
	const componentId = data?.componentId;
	const attainment = data?.attainment;
	const target = data?.target;
	const measuredAt = data?.measuredAt;
	const componentLabel = data?.componentLabel;
	return (
		isStringValue(componentId) &&
		componentId.length > 0 &&
		(componentLabel === undefined ||
			(isStringValue(componentLabel) && componentLabel.length > 0)) &&
		isFiniteNumber(attainment) &&
		isFiniteNumber(target) &&
		target > 0 &&
		target <= 1 &&
		isStringValue(measuredAt) &&
		!Number.isNaN(Date.parse(measuredAt))
	);
}

function applySloMeasured(
	row: StatusPageRow | undefined,
	event: EventEnvelope,
): StatusPageRow {
	const base = row ?? emptyRow(defaultScopeKey(event), event);
	const data = eventData(event);
	if (!isValidSlo(data)) return touch(base, event, {});
	const attainment = Math.min(1, Math.max(0, data.attainment));
	const status = statusFromAttainment(attainment, data.target);
	const existing = base.components[data.componentId];
	const isLate =
		existing?.lastSignalAt !== undefined &&
		Date.parse(data.measuredAt) < Date.parse(existing.lastSignalAt);
	const date = utcDate(data.measuredAt);
	const component: ComponentRow = {
		id: data.componentId,
		label: isLate
			? (existing?.label ?? data.componentLabel ?? data.componentId)
			: (data.componentLabel ?? existing?.label ?? data.componentId),
		status: isLate ? (existing?.status ?? status) : status,
		lastSignalAt: isLate
			? (existing?.lastSignalAt ?? data.measuredAt)
			: data.measuredAt,
		attainment: isLate ? (existing?.attainment ?? attainment) : attainment,
		target: isLate ? (existing?.target ?? data.target) : data.target,
		history:
			date === undefined
				? (existing?.history ?? {})
				: boundedHistory(existing?.history ?? {}, date, status),
	};
	return touch(base, event, {
		components: { ...base.components, [data.componentId]: component },
	});
}

function finishIncidentOpen(
	base: StatusPageRow,
	event: EventEnvelope,
	incident: IncidentRecord,
): StatusPageRow {
	const pending = { ...base.pendingIncidentOpens };
	delete pending[incident.id];
	const { pendingIncidentOpens: _pending, ...withoutPending } = base;
	const patch: Mutable<Partial<StatusPageRow>> = {
		incidents: { ...base.incidents, [incident.id]: incident },
	};
	if (Object.keys(pending).length > 0) patch.pendingIncidentOpens = pending;
	return touch(withoutPending, event, patch);
}

function applyIncidentOpened(
	row: StatusPageRow | undefined,
	event: EventEnvelope,
): StatusPageRow {
	const base = row ?? emptyRow(defaultScopeKey(event), event);
	const data = eventData(event);
	if (!isStringValue(data?.incidentId) || data.incidentId.length === 0) {
		return touch(base, event, {});
	}
	const existing = Object.hasOwn(base.incidents, data.incidentId)
		? base.incidents[data.incidentId]
		: undefined;
	const needsImpact =
		base.pendingIncidentOpens !== undefined &&
		Object.hasOwn(base.pendingIncidentOpens, data.incidentId);
	const impact =
		data.impact === "minor" ||
		data.impact === "major" ||
		data.impact === "critical"
			? data.impact
			: "minor";
	const state: IncidentState =
		data.currentStatus === "identified" ||
		data.currentStatus === "monitoring" ||
		data.currentStatus === "resolved"
			? data.currentStatus
			: "investigating";
	const affected = Array.isArray(data.affectedComponents)
		? data.affectedComponents.filter(
				(c): c is string => isStringValue(c) && c.length > 0,
			)
		: [];
	if (existing) {
		const mergedState = needsImpact
			? advanceIncidentState(existing.state, state)
			: existing.state;
		const incident: Mutable<IncidentRecord> = {
			...existing,
			state: mergedState,
			impact: needsImpact ? impact : existing.impact,
			title:
				existing.title === existing.id && isStringValue(data.title)
					? data.title
					: existing.title,
			affectedComponents:
				existing.affectedComponents.length > 0
					? existing.affectedComponents
					: Object.freeze(affected),
			openedAt:
				Date.parse(event.ts) < Date.parse(existing.openedAt)
					? event.ts
					: existing.openedAt,
			updatedAt:
				needsImpact && Date.parse(event.ts) > Date.parse(existing.updatedAt)
					? event.ts
					: existing.updatedAt,
		};
		if (mergedState === "resolved" && incident.resolvedAt === undefined)
			incident.resolvedAt = event.ts;
		return finishIncidentOpen(base, event, incident);
	}
	const incident: Mutable<IncidentRecord> = {
		id: data.incidentId,
		title:
			isStringValue(data.title) && data.title.length > 0
				? data.title
				: data.incidentId,
		state,
		impact,
		affectedComponents: Object.freeze(affected),
		openedAt: event.ts,
		updatedAt: event.ts,
		updates: Object.freeze([]),
	};
	if (state === "resolved") incident.resolvedAt = event.ts;
	return finishIncidentOpen(base, event, incident);
}

function applyIncidentProgress(
	row: StatusPageRow | undefined,
	event: EventEnvelope,
	options: { readonly public: boolean },
): StatusPageRow {
	const base = row ?? emptyRow(defaultScopeKey(event), event);
	const data = eventData(event);
	if (!isStringValue(data?.incidentId) || data.incidentId.length === 0) {
		return touch(base, event, {});
	}
	const nextState: IncidentState =
		data.currentStatus === "investigating" ||
		data.currentStatus === "identified" ||
		data.currentStatus === "monitoring" ||
		data.currentStatus === "resolved"
			? data.currentStatus
			: "investigating";
	const prior = Object.hasOwn(base.incidents, data.incidentId)
		? base.incidents[data.incidentId]
		: undefined;
	const existing: IncidentRecord = prior ?? {
		id: data.incidentId,
		title: data.incidentId,
		state: nextState,
		impact: "minor" as const,
		affectedComponents: Object.freeze([]),
		openedAt: event.ts,
		updatedAt: event.ts,
		updates: Object.freeze([]),
	};
	const state = advanceIncidentState(existing.state, nextState);
	const body = isStringValue(data.body) ? data.body : "";
	const incident: Mutable<IncidentRecord> = {
		...existing,
		state,
		updatedAt:
			Date.parse(event.ts) > Date.parse(existing.updatedAt)
				? event.ts
				: existing.updatedAt,
		updates: Object.freeze([
			...existing.updates,
			...(body.length > 0
				? [
						Object.freeze({
							state: nextState,
							body,
							at: event.ts,
							public: options.public,
						}),
					]
				: []),
		]),
	};
	if (state === "resolved" && existing.resolvedAt === undefined) {
		incident.resolvedAt = event.ts;
	}
	const patch: Mutable<Partial<StatusPageRow>> = {
		incidents: { ...base.incidents, [incident.id]: incident },
	};
	if (!prior)
		patch.pendingIncidentOpens = {
			...base.pendingIncidentOpens,
			[incident.id]: true,
		};
	return touch(base, event, patch);
}

function applyIncidentResolved(
	row: StatusPageRow | undefined,
	event: EventEnvelope,
): StatusPageRow {
	const base = row ?? emptyRow(defaultScopeKey(event), event);
	const data = eventData(event);
	if (!isStringValue(data?.incidentId) || data.incidentId.length === 0) {
		return touch(base, event, {});
	}
	const prior = Object.hasOwn(base.incidents, data.incidentId)
		? base.incidents[data.incidentId]
		: undefined;
	const existing: IncidentRecord = prior ?? {
		id: data.incidentId,
		title: data.incidentId,
		state: "resolved" as const,
		impact: "minor" as const,
		affectedComponents: Object.freeze([]),
		openedAt: event.ts,
		updatedAt: event.ts,
		updates: Object.freeze([]),
	};
	const summary =
		isStringValue(data.resolutionSummary) && data.resolutionSummary.length > 0
			? data.resolutionSummary
			: undefined;
	const incident: Mutable<IncidentRecord> = {
		...existing,
		state: "resolved",
		resolvedAt: existing.resolvedAt ?? event.ts,
		updatedAt:
			Date.parse(event.ts) > Date.parse(existing.updatedAt)
				? event.ts
				: existing.updatedAt,
		updates: Object.freeze([
			...existing.updates,
			...(summary !== undefined
				? [
						Object.freeze({
							state: "resolved" as const,
							body: summary,
							at: event.ts,
							public: true,
						}),
					]
				: []),
		]),
	};
	const patch: Mutable<Partial<StatusPageRow>> = {
		incidents: { ...base.incidents, [incident.id]: incident },
	};
	if (!prior)
		patch.pendingIncidentOpens = {
			...base.pendingIncidentOpens,
			[incident.id]: true,
		};
	return touch(base, event, patch);
}

function applyMaintenanceScheduled(
	row: StatusPageRow | undefined,
	event: EventEnvelope,
): StatusPageRow {
	const base = row ?? emptyRow(defaultScopeKey(event), event);
	const data = eventData(event);
	if (
		!isStringValue(data?.maintenanceId) ||
		data.maintenanceId.length === 0 ||
		!isStringValue(data.windowStart) ||
		Number.isNaN(Date.parse(data.windowStart)) ||
		!isStringValue(data.windowEnd) ||
		Number.isNaN(Date.parse(data.windowEnd)) ||
		Date.parse(data.windowEnd) < Date.parse(data.windowStart)
	) {
		return touch(base, event, {});
	}
	const existing = Object.hasOwn(base.maintenances, data.maintenanceId)
		? base.maintenances[data.maintenanceId]
		: undefined;
	const pendingStates = { ...base.pendingMaintenanceStates };
	const pendingState = Object.hasOwn(pendingStates, data.maintenanceId)
		? pendingStates[data.maintenanceId]
		: undefined;
	delete pendingStates[data.maintenanceId];
	const { pendingMaintenanceStates: _pending, ...withoutPending } = base;
	const maintenance: MaintenanceRecord = {
		id: data.maintenanceId,
		title:
			isStringValue(data.title) && data.title.length > 0
				? data.title
				: data.maintenanceId,
		state: existing?.state ?? pendingState ?? "scheduled",
		windowStart: data.windowStart,
		windowEnd: data.windowEnd,
		affectedComponents: Object.freeze(
			Array.isArray(data.affectedComponents)
				? data.affectedComponents.filter(
						(c): c is string => isStringValue(c) && c.length > 0,
					)
				: [],
		),
		expectedImpact: isStringValue(data.expectedImpact)
			? data.expectedImpact
			: "",
	};
	const patch: Mutable<Partial<StatusPageRow>> = {
		maintenances: { ...base.maintenances, [maintenance.id]: maintenance },
	};
	if (Object.keys(pendingStates).length > 0)
		patch.pendingMaintenanceStates = pendingStates;
	return touch(withoutPending, event, patch);
}

function applyMaintenanceUpdated(
	row: StatusPageRow | undefined,
	event: EventEnvelope,
): StatusPageRow {
	const base = row ?? emptyRow(defaultScopeKey(event), event);
	const data = eventData(event);
	if (!isStringValue(data?.maintenanceId) || data.maintenanceId.length === 0) {
		return touch(base, event, {});
	}
	const next =
		data.state === "scheduled" ||
		data.state === "in-progress" ||
		data.state === "completed" ||
		data.state === "canceled"
			? data.state
			: undefined;
	if (next === undefined) return touch(base, event, {});
	const existing = Object.hasOwn(base.maintenances, data.maintenanceId)
		? base.maintenances[data.maintenanceId]
		: undefined;
	if (!existing) {
		const pendingStates = { ...base.pendingMaintenanceStates };
		const previous = Object.hasOwn(pendingStates, data.maintenanceId)
			? (pendingStates[data.maintenanceId] ?? "scheduled")
			: "scheduled";
		return touch(base, event, {
			pendingMaintenanceStates: {
				...pendingStates,
				[data.maintenanceId]: advanceMaintenanceState(previous, next),
			},
		});
	}
	const maintenance: MaintenanceRecord = {
		...existing,
		state: advanceMaintenanceState(existing.state, next),
	};
	return touch(base, event, {
		maintenances: { ...base.maintenances, [maintenance.id]: maintenance },
	});
}

function applyPublished(
	row: StatusPageRow | undefined,
	event: EventEnvelope,
): StatusPageRow {
	const base = row ?? emptyRow(defaultScopeKey(event), event);
	const data = eventData(event);
	if (!isContentHash(data?.contentHash)) {
		return touch(base, event, {});
	}
	return touch(base, event, {
		published: {
			at: event.ts,
			contentHash: data.contentHash,
			components: Object.freeze(
				Array.isArray(data.components)
					? data.components.filter(
							(c): c is string => isStringValue(c) && c.length > 0,
						)
					: [],
			),
		},
	});
}

function applyUnpublished(
	row: StatusPageRow | undefined,
	event: EventEnvelope,
): StatusPageRow {
	const base = row ?? emptyRow(defaultScopeKey(event), event);
	const data = eventData(event);
	const { published: _dropped, ...rest } = base;
	return touch(rest, event, {
		lastUnpublished: {
			at: event.ts,
			reason: isStringValue(data?.reason) ? data.reason : "unpublished",
		},
	});
}

export function createStatusPageProjection(
	options: StatusPageProjectionOptions = {},
): Projection<StatusPageRow> {
	const key = options.scopeKey ?? defaultScopeKey;
	return defineProjection<StatusPageRow>({
		name: STATUS_PAGE_PROJECTION,
		key,
		on: {
			[STATUS_SIGNAL_EVENTS.SloMeasured]: applySloMeasured,
			[STATUS_SIGNAL_EVENTS.IncidentOpened]: applyIncidentOpened,
			[STATUS_SIGNAL_EVENTS.IncidentUpdated]: (row, event) =>
				applyIncidentProgress(row, event, { public: false }),
			[STATUS_SIGNAL_EVENTS.IncidentResolved]: applyIncidentResolved,
			[STATUS_SIGNAL_EVENTS.MaintenanceScheduled]: applyMaintenanceScheduled,
			[STATUS_SIGNAL_EVENTS.MaintenanceUpdated]: applyMaintenanceUpdated,
			[STATUS_PAGE_EVENTS.Published]: applyPublished,
			[STATUS_PAGE_EVENTS.Unpublished]: applyUnpublished,
			[STATUS_PAGE_EVENTS.IncidentPosted]: (row, event) =>
				applyIncidentProgress(row, event, { public: true }),
		},
	});
}
