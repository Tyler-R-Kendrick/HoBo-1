import type { EventInput } from "@hobo/core";
import { describe, expect, it } from "vitest";
import { projectReleaseUpgrade } from "../../src/compose/release-upgrade.js";
import type { OtelMetricPoint } from "../../src/ports.js";
import {
	CD_METRICS,
	createCdTelemetry,
	createReleaseSignals,
	encodeMetrics,
} from "../../src/telemetry/index.js";
import {
	context,
	MemoryEventStore,
	OPERATOR,
	T0,
	TENANT,
} from "../../src/testing/artifacts.js";

const secret = "CANARY_PRIVATE_device_URL_TOKEN";
function fixture() {
	const store = new MemoryEventStore();
	let seq = 0;
	let now = T0;
	async function write(events: EventInput[]) {
		await store.append("release", events, {
			tenant: TENANT,
			actor: OPERATOR,
			expectedSeq: seq,
		});
		seq += events.length;
	}
	const clock = () => now;
	return {
		base: { store, tenant: TENANT, now: clock },
		write,
		ctx: context(clock),
		tick(ms: number) {
			now += ms;
		},
	};
}
function alerts(points: OtelMetricPoint[]) {
	return Object.fromEntries(
		points
			.filter((p) => p.name === CD_METRICS.releaseAlert)
			.map((p) => [p.attributes.condition, p.value]),
	);
}
function counters(points: OtelMetricPoint[]) {
	return Object.fromEntries(
		points
			.filter((p) => p.name === CD_METRICS.releaseDecision)
			.map((p) => [p.attributes.decision, p.value]),
	);
}
const data = {
	operationId: "op",
	planDigest: "plan",
	stepId: "step",
	releaseId: secret,
	reason: secret,
	url: secret,
	device: secret,
};
describe("release signals", () => {
	it("fires and clears each condition once, keeps diagnostics authorized and suppresses replays", async () => {
		const f = fixture();
		let allowed = true;
		const signals = createReleaseSignals(f.base, {
			diagnostics: async () => allowed,
			verificationIntervalMs: 15000,
		});
		await f.write([
			{ type: "release.OperationIntent", data },
			{ type: "release.OperationUncertain", data },
			{ type: "release.StepObserved", data: { ...data, status: "PENDING" } },
			{ type: "release.DriftDetected", data: { ...data, authorized: false } },
		]);
		const first = await signals.collect(f.ctx);
		expect(alerts(first.points)).toEqual({ unauthorized: 1 });
		expect(counters(first.points)).toEqual({
			intent: 1,
			uncertain: 1,
			hold: 1,
			drift: 1,
		});
		expect(JSON.stringify(first)).not.toContain(secret);
		expect(first.spans).toHaveLength(4);
		expect(new Set(first.spans.map((s) => s.traceId)).size).toBe(1);
		expect(
			new Set(first.spans.map((s) => s.attributes["hobo.event.link"])).size,
		).toBe(4);
		allowed = false;
		f.tick(29999);
		expect((await signals.collect(f.ctx)).points).toEqual([]);
		f.tick(1);
		expect(alerts((await signals.collect(f.ctx)).points)).toEqual({
			missed: 1,
		});
		f.tick(270001);
		expect(alerts((await signals.collect(f.ctx)).points)).toEqual({
			uncertain: 1,
		});
		expect((await signals.collect(f.ctx)).points).toEqual([]);
		await f.write([
			{ type: "release.OperationAccepted", data },
			{ type: "release.StepObserved", data: { ...data, status: "READY" } },
			{ type: "release.DriftResolved", data },
		]);
		const resolved = await signals.collect(f.ctx);
		expect(resolved.spans).toEqual([]);
		expect(alerts(resolved.points)).toEqual({
			unauthorized: 0,
			uncertain: 0,
			missed: 0,
		});
		expect((await signals.collect(f.ctx)).points).toEqual([]);
		await expect(
			signals.collect({ ...f.ctx, tenant: "other" }),
		).rejects.toThrow("scope");
	});
	it("rebuilds timers and alert state across restarts without replaying counters, spans or alerts", async () => {
		const f = fixture();
		const restart = () =>
			createReleaseSignals(f.base, { diagnostics: async () => true }).collect(
				f.ctx,
			);
		await f.write([
			{ type: "release.OperationIntent", data },
			{ type: "release.OperationUncertain", data },
		]);
		const before = await projectReleaseUpgrade(f.base);
		expect(counters((await restart()).points)).toEqual({
			intent: 1,
			uncertain: 1,
		});
		expect(await restart()).toEqual({ points: [], spans: [] });
		expect(await projectReleaseUpgrade(f.base)).toEqual(before);
		f.tick(300001);
		expect(alerts((await restart()).points)).toEqual({ uncertain: 1 });
		expect(await restart()).toEqual({ points: [], spans: [] });
		await f.write([{ type: "release.OperationAccepted", data }]);
		const cleared = await restart();
		expect(alerts(cleared.points)).toEqual({ uncertain: 0 });
		expect(counters(cleared.points)).toEqual({ accepted: 1 });
		expect(
			cleared.points.filter((p) => p.name === CD_METRICS.provider),
		).toHaveLength(1);
		expect(cleared.spans).toHaveLength(1);
		expect(
			JSON.stringify(
				f.base.store
					.allEvents()
					.filter((e) => e.type === "telemetry.ReleaseCheckpoint"),
			),
		).not.toContain(secret);
		expect(await restart()).toEqual({ points: [], spans: [] });
	});
	it("keeps histogram buckets separate and treats missing exposure as unknown", async () => {
		const f = fixture();
		const telemetry = createCdTelemetry({
			...f.base,
			releaseSignals: {
				cohorts: async () => [
					{ enabled: true, assigned: 60, exposed: 12 },
					{ enabled: true, assigned: 40, exposed: 13 },
					{ enabled: false, assigned: 900, exposed: 900 },
					{ enabled: true, assigned: 100 },
				],
			},
		});
		await f.write([
			{ type: "release.IntakeStarted", data },
			{ type: "release.Recorded", data },
			{ type: "release.PlanAccepted", data },
			{ type: "release.OperationIntent", data },
			{ type: "release.OperationAccepted", data },
			{
				type: "release.StepObserved",
				data: { ...data, status: "HEALTH_BREACH" },
			},
			{ type: "release.ControlChanged", data: { ...data, paused: true } },
			{ type: "release.RecoveryRequested", data },
			{ type: "source.ResolutionVerified", data },
			{ type: "release.DuplicateSuppressed", data },
			{
				type: "release.CommandDecided",
				data: {
					response: { decision: "denied", reason: "INTEGRITY_MISMATCH" },
				},
			},
		]);
		const points = await telemetry.collect(f.ctx);
		expect(counters(points)).toMatchObject({
			unknown: 1,
			verified: 1,
			duplicate: 1,
			trust_refused: 1,
			recovery: 1,
		});
		expect(
			points
				.filter((p) => p.kind === "histogram")
				.map((p) => [p.name, p.value]),
		).toEqual([
			[CD_METRICS.ingest, 0],
			[CD_METRICS.provider, 0],
			[CD_METRICS.approval, 0],
			[CD_METRICS.stop, 0],
			[CD_METRICS.releaseExposure, 0.25],
		]);
		const payload = JSON.stringify(encodeMetrics(points, {}));
		expect(payload).toContain(
			'"bucketCounts":["0","0","0","0","1","0","0","0","0"]',
		);
		expect(payload).not.toContain(secret);
	});
	it("bounds 10,000 releases and counts dropped diagnostics without blocking durable writes", async () => {
		const f = fixture();
		const telemetry = createCdTelemetry({
			...f.base,
			releaseSignals: { diagnostics: async () => true },
			sink: {
				spans: async () => {
					throw new Error(secret);
				},
				metrics: async () => {
					throw new Error(secret);
				},
			},
		});
		await f.write(
			Array.from({ length: 10000 }, (_, i) => ({
				type: "release.Recorded",
				data: { releaseId: secret + i },
			})),
		);
		const batch = await Promise.all([
			telemetry.collect(f.ctx),
			telemetry.collect(f.ctx),
		]);
		const counts = batch.flatMap((p) =>
			p.filter((q) => q.attributes.decision === "eligible"),
		);
		expect(counts.map((p) => p.value)).toEqual([10000]);
		expect(batch.flat().length).toBeLessThan(15);
		await f.write([{ type: "release.OperationAccepted", data }]);
		await telemetry.export(f.ctx);
		expect(JSON.stringify(telemetry.health())).not.toContain(secret);
		const stats = await telemetry.collect(f.ctx);
		expect(counters(stats).dropped).toBeGreaterThan(0);
		await f.write([{ type: "release.OperationCancelled", data }]);
		expect(counters(await telemetry.collect(f.ctx)).cancelled).toBe(1);
	});
});
