import { createHash } from "node:crypto";
import {
	type EventEnvelope,
	type EventPosition,
	parseEventPosition,
} from "@hobo/core";
import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	objectAt,
	stringAt,
} from "../freight/json.js";
import type { CdBase, CdContext, OtelMetricPoint, OtelSpan } from "../ports.js";
import { CD_METRICS } from "./semconv.js";

const decisions = new Map([
	["source.ArtifactDiscovered", "discovered"],
	["source.ResolutionVerified", "verified"],
	["source.ResolutionPending", "pending"],
	["release.Recorded", "eligible"],
	["release.Withdrawn", "withdrawn"],
	["release.OperationIntent", "intent"],
	["release.OperationAccepted", "accepted"],
	["release.OperationUncertain", "uncertain"],
	["release.OperationCancelled", "cancelled"],
	["release.RecoveryRequested", "recovery"],
	["release.PlanAccepted", "plan"],
	["release.DriftDetected", "drift"],
	["release.DuplicateSuppressed", "duplicate"],
	["telemetry.ReleaseDuplicateSuppressed", "duplicate"],
	["resource.DriftDetected", "drift"],
	["release.TrustRefused", "trust_refused"],
]);
const maxPending = 1024;
type Clock = "ingest" | "approval" | "provider" | "stop";
type Alarm = "uncertain" | "missed" | "unauthorized";
export type ReleaseCohort = Readonly<{
	enabled: boolean;
	assigned: number;
	exposed?: number;
}>;
export type ReleaseSignalOptions = Readonly<{
	diagnostics?: (ctx: CdContext) => Promise<boolean>;
	cohorts?: (ctx: CdContext) => Promise<readonly ReleaseCohort[]>;
	verificationIntervalMs?: number;
}>;
const opaque = (input: string, size: number) =>
	createHash("sha256").update(input).digest("hex").slice(0, size);

export function createReleaseSignals(
	d: CdBase,
	options: ReleaseSignalOptions = {},
) {
	let cursor: EventPosition | undefined;
	const checkpoint = "cd-signal-cursor-" + opaque(d.tenant, 64);
	let sequence = 0;
	let refreshing = Promise.resolve();
	const pending = new Map<string, number>();
	const timers = new Map<string, number>();
	const alarms = new Map<Alarm, Map<string, number>>([
		["uncertain", new Map()],
		["missed", new Map()],
		["unauthorized", new Map()],
	]);
	const active = new Set<Alarm>();
	const samples: OtelMetricPoint[] = [];
	const spans: OtelSpan[] = [];
	const interval = options.verificationIntervalMs ?? 30000;
	if (!Number.isSafeInteger(interval) || interval <= 0)
		throw new RangeError("Invalid verification interval");
	function add(key: string, delta = 1) {
		pending.set(key, (pending.get(key) ?? 0) + delta);
	}
	function mark(
		keys: Map<string, number> | undefined,
		key: string,
		time: number,
	) {
		if (!keys || keys.has(key)) return;
		if (keys.size >= maxPending) {
			add("dropped");
			return;
		}
		keys.set(key, time);
	}
	function sample(name: string, value: number, atMs: number, unit: string) {
		if (samples.length >= maxPending) {
			add("dropped");
			return;
		}
		samples.push({
			name,
			value,
			atMs,
			unit,
			kind: "histogram",
			attributes: {},
		});
	}
	function timing(clock: Clock, key: string, atMs: number, finish: boolean) {
		if (!key) return;
		const id = `${clock}:${key}`;
		if (!finish) {
			mark(timers, id, atMs);
			return;
		}
		const from = timers.get(id);
		timers.delete(id);
		if (from !== undefined && from <= atMs)
			sample(CD_METRICS[clock], (atMs - from) / 1000, atMs, "s");
	}
	function alarm(name: Alarm, key: string, due: number | undefined) {
		const conditions = alarms.get(name);
		if (due === undefined) conditions?.delete(key);
		else mark(conditions, key, due);
	}
	function observe(e: EventEnvelope, diagnostics: boolean) {
		const at = Date.parse(e.ts);
		if (
			!Number.isSafeInteger(at) ||
			e.v !== 1 ||
			e.tenant !== d.tenant ||
			!isJsonObject(e.data)
		)
			return;
		const data = e.data;
		const op = stringAt(data, "operationId") ?? e.streamId;
		const plan = stringAt(data, "planDigest") ?? e.streamId;
		const step = `${plan}:${stringAt(data, "stepId") ?? ""}`;
		let decision = decisions.get(e.type);
		switch (e.type) {
			case "release.CommandDecided": {
				const result = objectAt(data, "response");
				if (stringAt(result, "decision") === "denied")
					decision = [
						"UNTRUSTED",
						"INTEGRITY_MISMATCH",
						"INSUFFICIENT_EVIDENCE",
					].includes(stringAt(result, "reason") ?? "")
						? "trust_refused"
						: "refused";
				break;
			}
			case "release.OperationIntent":
				timing("provider", op, at, false);
				break;
			case "release.OperationUncertain":
				alarm("uncertain", op, at + 300000);
				break;
			case "release.OperationAccepted":
			case "release.OperationCancelled":
				alarm("uncertain", op, undefined);
				timing("provider", op, at, true);
				if (e.type === "release.OperationAccepted")
					timing("approval", plan, at, true);
				break;
			case "release.StepObserved": {
				const status = stringAt(data, "status");
				if (data.originDrift === true || data.originDrift === false) {
					if (data.originDrift) {
						alarm("unauthorized", step, at);
						add("drift");
					} else {
						alarm("unauthorized", step, undefined);
						add("resolved");
					}
				}
				alarm("missed", step, undefined);
				if (status === "PENDING") alarm("missed", step, at + 2 * interval);
				if (status === "HEALTH_BREACH") timing("stop", plan, at, false);
				decision =
					status === "READY"
						? "ready"
						: status === "HEALTH_BREACH"
							? "breach"
							: "hold";
				break;
			}
			case "release.ControlChanged":
				if (data.paused === true) {
					timing("stop", plan, at, true);
					decision = "paused";
				} else if (data.paused === false) decision = "resumed";
				break;
			case "release.DriftDetected":
				if (data.authorized === false) alarm("unauthorized", step, at);
				break;
			case "release.DriftResolved":
				alarm("unauthorized", step, undefined);
				decision = "resolved";
				break;
			case "release.PlanAccepted":
				timing("approval", plan, at, false);
				break;
			case "release.Recorded": {
				const startedAt = e.meta?.intakeStartedAt;
				const id = stringAt(data, "releaseId") ?? "";
				if (
					isJsonNumber(startedAt) &&
					Number.isSafeInteger(startedAt) &&
					startedAt >= 0 &&
					startedAt <= at
				)
					timing("ingest", id, startedAt, false);
				timing("ingest", id, at, true);
				break;
			}
			case "release.IntakeStarted":
				timing("ingest", stringAt(data, "releaseId") ?? "", at, false);
				break;
		}
		if (!decision) return e.type === "release.IntakeStarted";
		add(decision);
		if (!diagnostics) return true;
		if (spans.length >= maxPending) {
			add("dropped");
			return true;
		}
		spans.push({
			name: "hobo.cd.release",
			kind: "internal",
			status: "unset",
			startMs: at,
			endMs: at,
			traceId: opaque(JSON.stringify([e.tenant, plan]), 32),
			spanId: opaque(JSON.stringify([e.tenant, e.id]), 16),
			attributes: {
				decision,
				"hobo.event.link": opaque(JSON.stringify([e.tenant, e.id]), 32),
			},
		});
		return true;
	}
	function flush(atMs: number) {
		const result = samples.splice(0);
		for (const [alarmName, conditions] of alarms) {
			const firing = [...conditions.values()].some((due) => atMs >= due);
			if (firing === active.has(alarmName)) continue;
			if (firing) active.add(alarmName);
			else active.delete(alarmName);
			result.push({
				name: CD_METRICS.releaseAlert,
				kind: "gauge",
				atMs,
				value: Number(firing),
				unit: "1",
				attributes: { condition: alarmName },
			});
		}
		for (const [decision, value] of pending)
			result.push({
				name: CD_METRICS.releaseDecision,
				kind: "counter",
				atMs,
				value,
				unit: "{decision}",
				attributes: { decision },
			});
		pending.clear();
		return { points: result, spans: spans.splice(0) };
	}
	async function restore() {
		let through: EventPosition | undefined;
		for await (const event of d.store.read(checkpoint)) {
			const { data } = event;
			if (
				event.tenant !== d.tenant ||
				event.v !== 1 ||
				event.type !== "telemetry.ReleaseCheckpoint" ||
				event.seq !== ++sequence ||
				!isJsonObject(data) ||
				!isJsonArray(data.active)
			)
				throw new Error("Invalid release signal cursor");
			const next = parseEventPosition(
				BigInt(stringAt(data, "position") ?? "-1"),
			);
			if (through !== undefined && next < through)
				throw new Error("Regressed release signal cursor");
			through = next;
			active.clear();
			for (const name of alarms.keys())
				if (data.active.includes(name)) active.add(name);
		}
		return through;
	}
	function discard() {
		sequence = 0;
		cursor = undefined;
		active.clear();
		pending.clear();
		timers.clear();
		for (const conditions of alarms.values()) conditions.clear();
		samples.length = 0;
		spans.length = 0;
	}
	async function read(ctx: CdContext) {
		const authorized = (await options.diagnostics?.(ctx)) === true;
		const cohorts = (await options.cohorts?.(ctx)) ?? [];
		const scope =
			cursor === undefined
				? { tenant: d.tenant }
				: { tenant: d.tenant, after: cursor };
		let changed = false;
		const through = cursor === undefined ? await restore() : undefined;
		for await (const { event, position } of d.store.readAll(scope)) {
			if (cursor !== undefined && position <= cursor) continue;
			const replay = through !== undefined && position <= through;
			const handled = observe(event, authorized && !replay);
			if (replay) {
				pending.clear();
				samples.length = 0;
			} else if (handled) changed = true;
			cursor = position;
		}
		if (through !== undefined && (cursor === undefined || cursor < through))
			throw new Error("Release signal history unavailable");
		const at = ctx.now();
		let total = 0;
		let exposed = 0;
		for (const group of cohorts) {
			if (!group.enabled) continue;
			if (
				group.exposed === undefined ||
				!Number.isSafeInteger(group.assigned) ||
				group.assigned < 1 ||
				!Number.isSafeInteger(group.exposed) ||
				group.exposed < 0 ||
				group.exposed > group.assigned
			) {
				add("unknown");
				continue;
			}
			total += group.assigned;
			exposed += group.exposed;
		}
		if (total > 0) sample(CD_METRICS.releaseExposure, exposed / total, at, "1");
		const batch = flush(at);
		if (
			cursor !== undefined &&
			(changed ||
				batch.points.some((point) => point.name === CD_METRICS.releaseAlert))
		) {
			const committed = await d.store.append(
				checkpoint,
				[
					{
						type: "telemetry.ReleaseCheckpoint",
						data: { position: cursor.toString(), active: [...active] },
					},
				],
				{ expectedSeq: sequence, tenant: d.tenant, actor: ctx.principal },
			);
			if (committed.appended.length !== 1)
				throw new Error("Release signal cursor not committed");
			sequence++;
		}
		return batch;
	}
	return {
		collect(ctx: CdContext) {
			const next = refreshing.then(async () => {
				if (ctx.tenant !== d.tenant)
					throw new Error("Release signal scope mismatch");
				try {
					return await read(ctx);
				} catch {
					discard();
					throw new Error("Release journal unavailable");
				}
			});
			refreshing = next.then(
				() => undefined,
				() => undefined,
			);
			return next;
		},
		lost(count: number) {
			if (Number.isSafeInteger(count) && count > 0) add("dropped", count);
		},
	};
}
