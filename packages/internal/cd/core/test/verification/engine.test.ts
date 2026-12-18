import { create } from "@bufbuild/protobuf";
import { describe, expect, it } from "vitest";
import {
	Aggregation,
	Cohort,
	Comparator,
	HealthSourceKind,
	ReconcileObservationRecordSchema,
	ReconcileStatus,
	SetRecordSchema,
	VerificationSpecRecordSchema,
	VerificationVerdict,
} from "../../src/_generated/cd_pb.js";
import { CD_EVENTS, CD_STREAMS } from "../../src/events.js";
import type {
	DesiredStateReader,
	HealthSource,
	RolloutId,
	SetId,
} from "../../src/ports.js";
import {
	createVerificationEngine,
	evaluateReleaseHealth,
	qualifies,
	REQUEST_CANARY_DEFAULTS,
	type ReleaseHealthObservation,
	type ReleaseHealthTarget,
	replayVerification,
	replayVerificationFromStore,
} from "../../src/verification/index.js";
import {
	bodyObject,
	camp,
	clock,
	comparisonSpec,
	context,
	fid,
	json,
	MemoryEventStore,
	MINUTE,
	query,
	RecordingTelemetry,
	RecordingVerifyPort,
	ScriptedHealthSource,
	ScriptedTransport,
	samples,
	T0,
	TENANT,
	thresholdSpec,
	unavailable,
} from "./fakes.js";

const BASELINE = [100, 101, 102, 103, 104, 105, 106, 107, 108, 109];
const WORSE = BASELINE.map((value) => value + 50);
const BETTER = BASELINE.map((value) => value - 50);

function harness(
	sources: readonly HealthSource[],
	options: {
		status?: number;
		suiteOk?: boolean;
		desired?: Pick<DesiredStateReader, "current" | "status">;
	} = {},
) {
	const store = new MemoryEventStore();
	const time = clock();
	const telemetry = new RecordingTelemetry();
	const http = new ScriptedTransport(() =>
		json(options.status ?? 200, { ok: true }),
	);
	const suites = new RecordingVerifyPort(() => options.suiteOk ?? true);
	const make = () =>
		createVerificationEngine({
			store,
			tenant: TENANT,
			now: time.now,
			sources,
			...(options.desired && { desired: options.desired }),
			suites,
			http: http.transport,
			telemetry,
		});
	return {
		store,
		time,
		telemetry,
		http,
		suites,
		engine: make(),
		make,
		ctx: context(time.now),
	};
}

function latencySource(canary: readonly number[]) {
	return new ScriptedHealthSource(HealthSourceKind.EXTENSION_1, ({ cohort }) =>
		cohort === Cohort.CANARY
			? samples(canary)
			: cohort === Cohort.BASELINE
				? samples(BASELINE)
				: samples([]),
	);
}

async function expectReplayMatches(store: MemoryEventStore) {
	const ids = store
		.streamIds()
		.filter((id) => id.startsWith("cd-verification-"));
	expect(ids.length).toBeGreaterThan(0);
	for (const streamId of ids) {
		const id = streamId.slice("cd-verification-".length);
		const replay = await replayVerificationFromStore(
			store,
			id as Parameters<typeof replayVerificationFromStore>[1],
		);
		if (replay)
			expect(replay, streamId).toMatchObject({ matches: true, mismatches: [] });
	}
}

it("checks observed readiness after restart against the exact deployed package and Set", async () => {
	const campId = camp("camp-a");
	const freightId = fid("sha256:f1");
	const deployment = {
		rolloutId: "rollout-1" as RolloutId,
		setId: "set-1" as SetId,
	};
	for (const [current, observed, status, expected] of [
		[freightId, "set-1", ReconcileStatus.CONVERGED, VerificationVerdict.PASS],
		[freightId, "old", ReconcileStatus.CONVERGED, VerificationVerdict.FAIL],
		["other", "set-1", ReconcileStatus.CONVERGED, VerificationVerdict.FAIL],
		[freightId, "set-1", ReconcileStatus.BLOCKED, VerificationVerdict.FAIL],
		[freightId, "", ReconcileStatus.UNSPECIFIED, VerificationVerdict.FAIL],
	] as const) {
		const h = harness([], {
			desired: {
				async current() {
					return create(SetRecordSchema, {
						campId,
						freightId: current,
						setId: deployment.setId,
					});
				},
				async status() {
					return observed
						? create(ReconcileObservationRecordSchema, {
								campId,
								status,
								setId: observed,
							})
						: undefined;
				},
			},
		});
		const spec = create(VerificationSpecRecordSchema, {
			suites: [{ suite: "hobo:observed-revision" }],
		});
		const id = await h.engine.start(
			{ spec, campId, freightId, cohortAware: false, deployment },
			h.ctx,
		);
		h.time.advance(10 * MINUTE);
		await h.make().tick(h.ctx);
		expect((await h.make().get(id))?.verdict).toBe(expected);
		await expectReplayMatches(h.store);
	}
});

it("isolates deployment-bound results across Sets and rollouts, including after restart", async () => {
	const h = harness([latencySource(BETTER)]);
	const input = {
		spec: comparisonSpec(),
		freightId: fid("sha256:f1"),
		campId: camp("camp-a"),
		cohortAware: true,
	};
	const deployment = {
		rolloutId: "rollout-1" as RolloutId,
		setId: "set-1" as SetId,
	};
	const otherSet = { ...deployment, setId: "set-2" as SetId };
	const otherRollout = { ...deployment, rolloutId: "rollout-2" as RolloutId };
	const id = await h.engine.start({ ...input, deployment }, h.ctx);
	expect(await h.engine.getForDeployment?.(id, deployment)).toBeUndefined();
	const restarted = h.make();
	expect(await restarted.start({ ...input, deployment }, h.ctx)).toBe(id);
	const otherSetId = await restarted.start(
		{ ...input, deployment: otherSet },
		h.ctx,
	);
	const otherRolloutId = await restarted.start(
		{ ...input, deployment: otherRollout },
		h.ctx,
	);
	const legacyId = await restarted.start(input, h.ctx);
	expect(new Set([id, otherSetId, otherRolloutId, legacyId]).size).toBe(4);
	h.time.advance(10 * MINUTE);
	await restarted.tick(h.ctx);
	const reader = h.make();
	expect(await reader.getForDeployment?.(id, deployment)).toMatchObject({
		verificationId: id,
		verdict: VerificationVerdict.PASS,
	});
	expect(await reader.getForDeployment?.(id, otherSet)).toBeUndefined();
	expect(await reader.getForDeployment?.(id, otherRollout)).toBeUndefined();
	expect(await reader.getForDeployment?.(legacyId, deployment)).toBeUndefined();
});

describe("verification engine: canary vs baseline", () => {
	it("canary significantly worse → FAIL, recorded with per-check outcomes and evidence", async () => {
		const source = latencySource(WORSE);
		const h = harness([source]);
		const id = await h.engine.start(
			{
				spec: comparisonSpec(),
				freightId: fid("sha256:f1"),
				campId: camp("camp-a"),
				cohortAware: true,
			},
			h.ctx,
		);
		expect(await h.engine.tick(h.ctx)).toEqual([]);
		expect(source.calls).toEqual([]);
		h.time.advance(10 * MINUTE);
		const [result] = await h.engine.tick(h.ctx);
		expect(result?.verdict).toBe(VerificationVerdict.FAIL);
		expect(result?.checks[0]?.reason?.code).toBe("verification-canary-worse");
		expect(qualifies(result?.verdict ?? VerificationVerdict.UNSPECIFIED)).toBe(
			false,
		);
		expect(
			source.calls.map((call) => [call.cohort, call.fromMs, call.toMs]),
		).toEqual([
			[Cohort.CANARY, T0, T0 + 10 * MINUTE],
			[Cohort.BASELINE, T0, T0 + 10 * MINUTE],
		]);
		const types = h.store
			.events(CD_STREAMS.verification(id))
			.map((event) => event.type);
		expect(types[0]).toBe(CD_EVENTS.VerificationStarted);
		expect(
			types.filter((type) => type === CD_EVENTS.RolloutEvidenceObserved),
		).toHaveLength(20);
		expect(types[types.length - 1]).toBe(CD_EVENTS.VerificationCompleted);
		expect(await h.engine.get(id)).toEqual(result);
		await expectReplayMatches(h.store);
	});

	it("canary significantly better → PASS", async () => {
		const h = harness([latencySource(BETTER)]);
		await h.engine.start(
			{
				spec: comparisonSpec(),
				freightId: fid("sha256:f1"),
				campId: camp("camp-a"),
				cohortAware: true,
			},
			h.ctx,
		);
		h.time.advance(10 * MINUTE);
		const [result] = await h.engine.tick(h.ctx);
		expect(result?.verdict).toBe(VerificationVerdict.PASS);
		expect(qualifies(result?.verdict ?? VerificationVerdict.UNSPECIFIED)).toBe(
			true,
		);
		await expectReplayMatches(h.store);
	});
});

describe("verification engine fails closed (I5)", () => {
	it("health source returns no data → FAIL; no qualification (§10)", async () => {
		const h = harness([
			new ScriptedHealthSource(HealthSourceKind.EXTENSION_1, () => samples([])),
		]);
		await h.engine.start(
			{
				spec: thresholdSpec(),
				freightId: fid("sha256:f1"),
				campId: camp("camp-a"),
				cohortAware: false,
			},
			h.ctx,
		);
		h.time.advance(10 * MINUTE);
		const [result] = await h.engine.tick(h.ctx);
		expect(result?.verdict).toBe(VerificationVerdict.FAIL);
		expect(result?.checks[0]?.reason?.code).toBe("verification-no-data");
		await expectReplayMatches(h.store);
	});

	it("deadline → INCONCLUSIVE, which does not qualify", async () => {
		const h = harness([
			new ScriptedHealthSource(HealthSourceKind.EXTENSION_1, () =>
				samples([0.01, 0.01]),
			),
		]);
		await h.engine.start(
			{
				spec: thresholdSpec(),
				freightId: fid("sha256:f1"),
				campId: camp("camp-a"),
				cohortAware: false,
			},
			h.ctx,
		);
		h.time.advance(10 * MINUTE);
		expect(await h.engine.tick(h.ctx)).toEqual([]);
		h.time.advance(20 * MINUTE);
		const [result] = await h.engine.tick(h.ctx);
		expect(result?.verdict).toBe(VerificationVerdict.INCONCLUSIVE);
		expect(result?.reasons.map((r) => r.code)).toContain(
			"verification-deadline-exceeded",
		);
		expect(qualifies(result?.verdict ?? VerificationVerdict.UNSPECIFIED)).toBe(
			false,
		);
		await expectReplayMatches(h.store);
	});

	it("an unavailable source is retried each tick; recovery completes on the late data", async () => {
		let down = true;
		const h = harness([
			new ScriptedHealthSource(HealthSourceKind.EXTENSION_1, () =>
				down ? unavailable() : samples([0.01, 0.02, 0.01]),
			),
		]);
		await h.engine.start(
			{
				spec: thresholdSpec(),
				freightId: fid("sha256:f1"),
				campId: camp("camp-a"),
				cohortAware: false,
			},
			h.ctx,
		);
		h.time.advance(10 * MINUTE);
		expect(await h.engine.tick(h.ctx)).toEqual([]);
		expect(
			h.telemetry.named("hobo.cd.verification.source.failures"),
		).toHaveLength(1);
		down = false;
		h.time.advance(MINUTE);
		const [result] = await h.engine.tick(h.ctx);
		expect(result?.verdict).toBe(VerificationVerdict.PASS);
		await expectReplayMatches(h.store);
	});

	it("a source that stays down fails at the deadline", async () => {
		const h = harness([
			new ScriptedHealthSource(HealthSourceKind.EXTENSION_1, () => "throw"),
		]);
		await h.engine.start(
			{
				spec: thresholdSpec(),
				freightId: fid("sha256:f1"),
				campId: camp("camp-a"),
				cohortAware: false,
			},
			h.ctx,
		);
		h.time.advance(30 * MINUTE);
		const [result] = await h.engine.tick(h.ctx);
		expect(result?.verdict).toBe(VerificationVerdict.FAIL);
		expect(result?.reasons.map((r) => r.code)).toContain(
			"verification-source-unavailable",
		);
		await expectReplayMatches(h.store);
	});

	it("an unconfigured source kind fails at window end instead of waiting", async () => {
		const h = harness([]);
		await h.engine.start(
			{
				spec: thresholdSpec(),
				freightId: fid("sha256:f1"),
				campId: camp("camp-a"),
				cohortAware: false,
			},
			h.ctx,
		);
		h.time.advance(10 * MINUTE);
		const [result] = await h.engine.tick(h.ctx);
		expect(result?.verdict).toBe(VerificationVerdict.FAIL);
		expect(result?.reasons.map((r) => r.code)).toContain(
			"health-source-unconfigured",
		);
	});

	it("a refused spec is recorded and completes FAIL at once", async () => {
		const h = harness([]);
		const id = await h.engine.start(
			{
				spec: thresholdSpec({ thresholds: [] }),
				freightId: fid("sha256:f1"),
				campId: camp("camp-a"),
				cohortAware: false,
			},
			h.ctx,
		);
		const result = await h.engine.get(id);
		expect(result?.verdict).toBe(VerificationVerdict.FAIL);
		expect(result?.reasons.map((r) => r.code)).toEqual([
			"verification-spec-empty",
		]);
		expect(await h.engine.tick(h.ctx)).toEqual([]);
		await expectReplayMatches(h.store);
	});

	it("error-budget burn above the ceiling fails (error-budget-deploy-gate semantics)", async () => {
		const spec = thresholdSpec({
			maxErrorBudgetBurn: 2,
			thresholds: [
				{
					query: query("burn", { unit: "burn_rate" }),
					aggregation: Aggregation.MAX,
					comparator: Comparator.LT,
					value: 100,
				},
			],
		});
		const h = harness([
			new ScriptedHealthSource(HealthSourceKind.EXTENSION_1, () =>
				samples([0.5, 1.5, 8]),
			),
		]);
		await h.engine.start(
			{
				spec,
				freightId: fid("sha256:f1"),
				campId: camp("camp-a"),
				cohortAware: false,
			},
			h.ctx,
		);
		h.time.advance(10 * MINUTE);
		const [result] = await h.engine.tick(h.ctx);
		expect(result?.verdict).toBe(VerificationVerdict.FAIL);
		expect(
			result?.checks.find((c) => c.check === "error-budget")?.reason?.code,
		).toBe("verification-error-budget-exhausted");
		await expectReplayMatches(h.store);
	});
});

describe("probes and suites", () => {
	const spec = () =>
		thresholdSpec({
			thresholds: [],
			probes: [
				{
					name: "health",
					urlRef: "https://api.example.com/healthz",
					intervalMs: BigInt(2 * MINUTE),
					expectStatus: 200,
				},
			],
			suites: [{ suite: "smoke" }],
		});

	it("probes fire on their interval through HttpTransport; suites run once at window end via VerifyPort", async () => {
		const h = harness([]);
		const id = await h.engine.start(
			{
				spec: spec(),
				freightId: fid("sha256:f1"),
				campId: camp("camp-a"),
				cohortAware: false,
			},
			h.ctx,
		);
		for (let minute = 0; minute < 10; minute += 1) {
			expect(await h.engine.tick(h.ctx)).toEqual([]);
			h.time.advance(MINUTE);
		}
		const [result] = await h.engine.tick(h.ctx);
		expect(result?.verdict).toBe(VerificationVerdict.PASS);
		expect(h.http.requests.map((r) => [r.method, r.url, r.timeoutMs])).toEqual(
			Array.from({ length: 5 }, () => [
				"GET",
				"https://api.example.com/healthz",
				5_000,
			]),
		);
		expect(h.suites.calls).toEqual([
			{ suite: "smoke", campId: "camp-a", freightId: "sha256:f1" },
		]);
		expect(
			h.store
				.events(CD_STREAMS.verification(id))
				.filter((e) => e.type === CD_EVENTS.RolloutEvidenceObserved),
		).toHaveLength(6);
		expect(
			h.telemetry.named("hobo.cd.verification.probe.attempts"),
		).toHaveLength(5);
		await expectReplayMatches(h.store);
	});

	it("a probe answering the wrong status fails the verification", async () => {
		const h = harness([], { status: 503 });
		const id = await h.engine.start(
			{
				spec: spec(),
				freightId: fid("sha256:f1"),
				campId: camp("camp-a"),
				cohortAware: false,
			},
			h.ctx,
		);
		for (let minute = 0; minute <= 10; minute += 2) {
			await h.engine.tick(h.ctx);
			h.time.advance(2 * MINUTE);
		}
		const result = await h.engine.get(id);
		expect(result?.verdict).toBe(VerificationVerdict.FAIL);
		expect(
			result?.checks.find((c) => c.check === "probe:health")?.reason?.code,
		).toBe("verification-probe-failed");
		await expectReplayMatches(h.store);
	});
});

describe("durability and idempotency", () => {
	it("start is idempotent while running (I12)", async () => {
		const h = harness([latencySource(BETTER)]);
		const input = {
			spec: comparisonSpec(),
			freightId: fid("sha256:f1"),
			campId: camp("camp-a"),
			cohortAware: true,
		};
		const first = await h.engine.start(input, h.ctx);
		h.time.advance(MINUTE);
		expect(await h.engine.start(input, h.ctx)).toBe(first);
		expect(h.store.streamIds()).toHaveLength(1);
	});

	it("a crash resumes from the journal: a new engine completes the running verification", async () => {
		const h = harness([latencySource(WORSE)]);
		const id = await h.engine.start(
			{
				spec: comparisonSpec(),
				freightId: fid("sha256:f1"),
				campId: camp("camp-a"),
				cohortAware: true,
			},
			h.ctx,
		);
		const restarted = h.make();
		h.time.advance(10 * MINUTE);
		const [result] = await restarted.tick(h.ctx);
		expect(result?.verificationId).toBe(id);
		expect(result?.verdict).toBe(VerificationVerdict.FAIL);
		await expectReplayMatches(h.store);
	});

	it("two engines ticking one verification complete it exactly once", async () => {
		const h = harness([latencySource(BETTER)]);
		const id = await h.engine.start(
			{
				spec: comparisonSpec(),
				freightId: fid("sha256:f1"),
				campId: camp("camp-a"),
				cohortAware: true,
			},
			h.ctx,
		);
		const other = h.make();
		h.time.advance(10 * MINUTE);
		const results = await Promise.all([
			h.engine.tick(h.ctx),
			other.tick(h.ctx),
		]);
		expect(results.flat()).toHaveLength(1);
		expect(
			h.store
				.events(CD_STREAMS.verification(id))
				.filter((e) => e.type === CD_EVENTS.VerificationCompleted),
		).toHaveLength(1);
	});

	it("replay detects a tampered journal", async () => {
		const h = harness([latencySource(WORSE)]);
		const id = await h.engine.start(
			{
				spec: comparisonSpec(),
				freightId: fid("sha256:f1"),
				campId: camp("camp-a"),
				cohortAware: true,
			},
			h.ctx,
		);
		h.time.advance(10 * MINUTE);
		await h.engine.tick(h.ctx);
		const events = [...h.store.events(CD_STREAMS.verification(id))];
		const tampered = events.map((event) => {
			const data = bodyObject(event.data);
			return event.type === CD_EVENTS.RolloutEvidenceObserved &&
				data.cohort === "COHORT_CANARY"
				? { ...event, data: { ...data, value: 1 } }
				: event;
		});
		expect(replayVerification(tampered)?.matches).toBe(false);
	});
});

it("dispatches and replays an imported custom metric source by its stable ID", async () => {
	let calls = 0;
	const source: HealthSource = {
		kind: "warehouse.latency",
		async query(input) {
			calls++;
			return {
				ok: true,
				value: { values: [2, 3, 4], fromMs: input.fromMs, toMs: input.toMs },
			};
		},
	};
	const h = harness([source]);
	const spec = thresholdSpec();
	const health = spec.thresholds[0]?.query;
	if (!health) throw new Error("invalid metric fixture");
	health.source = HealthSourceKind.UNSPECIFIED;
	health.sourceRef = source.kind.toString();
	const id = await h.engine.start(
		{
			spec,
			freightId: fid("sha256:custom"),
			campId: camp("camp-custom"),
			cohortAware: false,
		},
		h.ctx,
	);
	h.time.advance(10 * MINUTE);
	await h.engine.tick(h.ctx);
	expect(calls).toBeGreaterThan(0);
	const events = h.store.events(CD_STREAMS.verification(id));
	expect(
		events.some((event) => bodyObject(event.data).source === source.kind),
	).toBe(true);
	expect(replayVerification(events)?.matches).toBe(true);
});

describe("release health by target and immutable revision", () => {
	const scope = {
		tenant: TENANT,
		targetId: "east/shop",
		stepId: "checkout-2.4-at-5",
		revision: "rev-new",
		source: "gateway",
	};
	const target: ReleaseHealthTarget = {
		...scope,
		startedAt: T0 - MINUTE,
		policy: { ...REQUEST_CANARY_DEFAULTS, stableRevision: "rev-old" },
	};
	const stream = (until = 600) => {
		const seconds = Array.from(
			{ length: Math.ceil(until / 60) },
			(_, i) => i * 60,
		);
		return [...seconds, until].map((second) => sample(second));
	};
	function sample(second: number): ReleaseHealthObservation {
		const windowEnd = T0 + second * 1000;
		const counts = {
			windowStart: windowEnd - 1000,
			windowEnd,
			numerator: 0,
			denominator: 100,
		};
		return {
			...scope,
			...counts,
			unit: "requests",
			evidence: "serving",
			observedAt: windowEnd,
			baseline: { ...counts, revision: "rev-old" },
		};
	}
	function evaluate(
		at: number,
		observations: readonly ReleaseHealthObservation[],
		approved = target,
	) {
		return evaluateReleaseHealth(
			approved,
			observations,
			context(() => T0 + at * 1000),
		);
	}
	it("credits only measured intervals at the 599/600 and 90/91 second boundaries", () => {
		expect(evaluate(600, stream(599))).toMatchObject({
			action: "hold",
			healthyForMs: 599000,
		});
		expect(evaluate(600, stream())).toMatchObject({
			state: "healthy",
			action: "advance",
			verdict: VerificationVerdict.PASS,
			healthyForMs: 600000,
		});
		expect(evaluate(690, stream()).state).toBe("healthy");
		expect(evaluate(691, stream())).toMatchObject({
			state: "stale",
			action: "hold",
		});
		for (const gap of [90, 91]) {
			const steps = [
				0,
				60,
				120,
				180,
				240,
				240 + gap,
				360,
				420,
				480,
				540,
				600,
			].map(sample);
			expect(evaluate(600, steps).action).toBe(gap === 90 ? "advance" : "hold");
		}
	});
	it("compares exact rates and holds at 99 requests without double-counting repeated windows", () => {
		const first = stream().slice(0, -1);
		const last = sample(600);
		for (const [total, errors, stableErrors, expected] of [
			[0, 0, 0, "hold"],
			[99, 0, 0, "hold"],
			[100, 0, 0, "advance"],
			[1000, 9, 5, "advance"],
			[1000, 10, 5, "advance"],
			[1000, 11, 6, "halt"],
			[1000, 6, 2, "advance"],
			[1000, 7, 2, "advance"],
			[1000, 8, 2, "halt"],
		] as const) {
			const baseline = {
				...last,
				revision: "rev-old",
				numerator: stableErrors,
				denominator: total,
			};
			const window = {
				...last,
				numerator: errors,
				denominator: total,
				baseline,
			};
			expect(evaluate(600, [...first, window, window]).action).toBe(expected);
		}
	});
	it("holds on unpaired, mismatched, malformed, future or stale evidence and resets the full interval", () => {
		const last = sample(600);
		const baseline = {
			revision: "rev-old",
			windowStart: last.windowStart,
			windowEnd: last.windowEnd,
			numerator: 0,
			denominator: 100,
		};
		const { baseline: _omitted, ...unpaired } = last;
		for (const invalid of [
			unpaired,
			{ ...last, revision: "other" },
			{ ...last, baseline: { ...baseline, revision: "other" } },
			{ ...last, baseline: { ...baseline, windowStart: last.windowStart - 1 } },
			{ ...last, baseline: { ...baseline, denominator: 0 } },
			{ ...last, denominator: 0 },
			{ ...last, numerator: -1 },
			{ ...last, observedAt: T0 + 601000 },
			{ ...last, unit: "users" as const },
			{ ...last, source: "unauthorized" },
		]) {
			const result = evaluate(600, [...stream().slice(0, -1), invalid]);
			expect(result.action).toBe("hold");
		}
		const interrupted = stream();
		interrupted[5] = { ...sample(300), revision: "wrong" };
		expect(evaluate(600, interrupted)).toMatchObject({
			state: "unknown",
			action: "hold",
			healthyForMs: 240000,
		});
		expect(evaluate(700, [{ ...last, observedAt: T0 + 700000 }]).action).toBe(
			"hold",
		);
	});
	it("replays delayed and duplicate evidence after restart, scopes it per target and latches a confirmed breach", () => {
		const sequence = stream();
		const initial = sequence.slice(0, 6);
		expect(evaluate(300, initial)).toMatchObject({
			action: "hold",
			healthyForMs: 300000,
		});
		const resumed = [
			...structuredClone(initial),
			...sequence.slice(6).reverse(),
			...sequence.slice(2, 7),
		];
		const breach = { ...sample(300), numerator: 2 };
		for (const override of [
			{ tenant: "south" },
			{ targetId: "west" },
			{ stepId: "checkout-2.4-at-25" },
		]) {
			expect(evaluate(600, [...resumed, { ...breach, ...override }])).toEqual(
				evaluate(600, sequence),
			);
		}
		for (const duplicates of [
			[...resumed, breach],
			[breach, ...resumed],
		]) {
			expect(evaluate(600, duplicates).action).toBe("halt");
		}
		const failed = [...sequence.slice(0, 5), breach, ...sequence.slice(6)];
		expect(evaluate(600, [...failed].reverse())).toMatchObject({
			state: "unhealthy",
			action: "halt",
			verdict: VerificationVerdict.FAIL,
		});
		expect(
			evaluate(600, [...resumed, { ...sample(300), denominator: 110 }]).action,
		).toBe("hold");
		expect(
			evaluate(600, resumed, { ...target, stepId: "separate" }).state,
		).toBe("unknown");
	});
	it("uses exact arithmetic for differing traffic volumes, and isolates policy per target", () => {
		const observations = stream().slice(0, -1);
		const last = sample(600);
		const current = { ...last, numerator: 1, denominator: 100 };
		const stable = {
			revision: "rev-old",
			windowStart: last.windowStart,
			windowEnd: last.windowEnd,
			numerator: 10,
			denominator: 2000,
		};
		const readings = [...observations, { ...current, baseline: stable }];
		expect(evaluate(600, readings).action).toBe("advance");
		expect(
			evaluate(600, [
				...observations,
				{ ...current, baseline: { ...stable, numerator: 9 } },
			]).action,
		).toBe("halt");
		const stricter = {
			...target,
			policy: {
				...REQUEST_CANARY_DEFAULTS,
				stableRevision: "rev-old",
				maxErrorBps: 99,
			},
		};
		expect(evaluate(600, readings, stricter).action).toBe("halt");
		expect(evaluate(600, readings, { ...target, tenant: "south" }).action).toBe(
			"hold",
		);
		expect(
			evaluate(600, readings, { ...target, startedAt: T0 + MINUTE }).action,
		).toBe("hold");
		expect(
			evaluate(600, readings, {
				...stricter,
				policy: { ...stricter.policy, soakMs: -1 },
			}).action,
		).toBe("hold");
	});
	it("uses separately approved installed-device criteria and never infers installs from availability", () => {
		const approved: ReleaseHealthTarget = {
			...target,
			source: "consented-device-probe",
			policy: {
				kind: "probe",
				unit: "devices",
				evidence: "installed",
				soakMs: 30000,
				maxAgeMs: 10000,
				maxGapMs: 30000,
				minSamples: 10,
				minSuccessBps: 9000,
			},
		};
		const readings = [0, 30].map((second) => {
			const { baseline: _discard, ...reading } = sample(second);
			return {
				...reading,
				source: approved.source,
				numerator: 9,
				denominator: 10,
				unit: "devices" as const,
				evidence: "installed" as const,
			};
		});
		expect(evaluate(30, readings, approved).action).toBe("advance");
		expect(
			evaluate(
				30,
				readings.map((item) => ({ ...item, numerator: 8 })),
				approved,
			).action,
		).toBe("halt");
		for (const evidence of [
			"assigned",
			"published",
			"flag-changed",
			"available",
			"accepted",
		] as const)
			expect(
				evaluate(
					30,
					readings.map((item) => ({ ...item, evidence })),
					approved,
				).action,
			).toBe("hold");
		expect(
			evaluate(
				30,
				readings.map((item) => ({ ...item, unit: "assignments" })),
				approved,
			).action,
		).toBe("hold");
	});
});
