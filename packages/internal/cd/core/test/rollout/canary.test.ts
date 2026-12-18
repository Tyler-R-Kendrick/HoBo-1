import { expect, it } from "vitest";
import { RolloutStrategy } from "../../src/_generated/cd_pb.js";
import { createDeliveryAdvisor } from "../../src/rollout/advisor.js";
import { createCanaryRehearsal } from "../../src/rollout/canary.js";
import { stageRoutingPlan } from "../../src/rollout/routing.js";
import { createReleaseMonitor } from "../../src/telemetry/observations.js";
import { setId } from "../sets/fakes.js";
import { camp, context, OPERATOR, promotion, spec, TENANT } from "./fakes.js";
import { rig } from "./rig.js";

async function fixture() {
	const r = rig();
	const campId = camp("stage-a");
	const fresh = `sha256:${"a".repeat(64)}`;
	const old = `sha256:${"b".repeat(64)}`;
	r.desired.promoted(campId, fresh);
	const target = await r.desired.current(campId);
	const status = await r.desired.status(campId);
	const prior = r.desired.sets.get(target?.predecessorSetId ?? "");
	if (!target || !prior || !status) throw new Error("Missing staging Set");
	prior.freightId = old;
	for (const set of [prior, target]) {
		set.tenant = TENANT;
		set.environment = "staging";
		set.gateDecisionId = "gate";
		set.resolvedSetDigest = set.freightId;
	}
	status.observedAt = new Date(r.time.now()).toISOString();
	status.fenceToken = "1";
	r.verification.script = () => "pending";
	const result = await r.orchestrator.plan(
		{
			promotion: promotion({
				targets: [campId],
				freight: fresh,
				strategy: RolloutStrategy.CANARY,
			}),
			obligations: [],
			verification: spec(),
			stagePercents: [5, 25, 50, 100],
			windows: ["staging"],
		},
		r.ctx,
	);
	if (!result.ok) throw new Error("Fixture plan refused");
	const plan = result.value;
	const snapshot = await r.orchestrator.run(plan, r.ctx);
	const { rolloutId } = snapshot;
	const { now, advance } = r.time;
	const agent = context(now, { kind: "agent", id: "observer-agent" });
	const binding = {
		tenant: TENANT,
		environment: "staging",
		campId,
		rolloutId,
		current: setId(target.setId),
		predecessor: setId(prior.setId),
		agent: agent.principal.id,
		operator: OPERATOR.id,
		observer: "probe",
		policyDigest: `sha256:${"a".repeat(64)}`,
		manualOnly: false,
	};
	const guard = createCanaryRehearsal(binding);
	const release = {
		version: "1",
		revision: "v1",
		digest: old,
		commit: "a".repeat(40),
		promotionId: "old",
		ciRun: "run1",
	};
	const common = {
		tenant: TENANT,
		service: "api",
		project: "cart",
		environment: "staging",
	};
	const monitor = createReleaseMonitor({
		...common,
		layer: "application",
		metric: "errors",
		deployment: {
			stationId: "s",
			yardId: "y",
			campId,
			provider: "aws",
			region: "east",
			baseline: release,
			candidate: {
				...release,
				version: "2",
				revision: "v2",
				digest: fresh,
				promotionId: plan.promotionId,
			},
		},
	});
	for (let i = 4; i >= 0; i--) {
		const atMs = now() - 60000 * i;
		const point = { atMs, unit: "1", traffic: 1000, value: 0, attributes: {} };
		const clock = context(() => atMs);
		await monitor.baseline(point, clock);
		await monitor.candidate({ ...point, value: 0.2 }, clock);
	}
	const advise = createDeliveryAdvisor({
		...common,
		campId,
		current: binding.current,
		predecessor: binding.predecessor,
		policyDigest: binding.policyDigest,
		limit: 0.01,
		minTraffic: 100,
		monitor,
		desired: r.desired,
		checks: async () => ({
			ci: true,
			provenance: true,
			reversalTested: true,
			dataCompatible: true,
			capacity: true,
			window: true,
			posture: true,
			budget: true,
		}),
	});
	const advice = await advise(agent);
	if (advice.action !== "reverse")
		throw new Error("Regression not established");
	const measure = (candidatePercent: number) => ({
		tenant: TENANT,
		campId,
		rolloutId,
		source: "probe",
		atMs: now(),
		candidatePercent,
		requests: 1000,
	});
	const trial = {
		plan,
		snapshot,
		advice,
		measurement: measure(5),
		incident: "c".repeat(64),
		reversalTested: true,
		windowUntilMs: now() + 3600000,
	};
	const shadow = guard.trial(trial, agent);
	if (shadow.decision !== "shadow")
		throw new Error(
			`Expected shadow, received ${shadow.decision} at ${snapshot.status}/${snapshot.stageIndex}/${snapshot.percent}`,
		);
	const grant = {
		mode: "manual" as const,
		owner: OPERATOR.id,
		scope: shadow.scope,
		issuedAtMs: now(),
		expiresAtMs: now() + 300000,
	};
	const automatic = {
		...grant,
		mode: "preauthorized" as const,
		scope: shadow.ceiling,
	};
	async function shift(percent: number) {
		const route = stageRoutingPlan({
			tenant: TENANT,
			rolloutId,
			campId,
			percent,
			atMs: now(),
		});
		await r.traffic.shift({
			campId,
			plan: route,
			signal: new AbortController().signal,
		});
		expect((await r.traffic.status(campId, route.planId))?.active).toBe(true);
	}
	return {
		r,
		agent,
		guard,
		grant,
		trial,
		binding,
		advance,
		measure,
		automatic,
		shift,
	};
}

it.each(["manual", "preauthorized"] as const)(
	"rehearses one %s reduction, checks independent traffic and confirms bounded restoration",
	async (mode) => {
		const {
			r,
			agent,
			guard,
			grant,
			trial,
			binding,
			advance,
			measure,
			automatic,
			shift,
		} = await fixture();
		expect(r.traffic.percents(binding.campId)).toEqual([5]);
		const input = { ...trial, grant: mode === "manual" ? grant : automatic };
		const reduction = guard.trial(input, agent);
		expect(reduction.decision).toBe("reduce");
		if (reduction.decision !== "reduce") return;
		expect(reduction.receipt).toMatch(/^[0-9a-f]{64}$/);
		await shift(reduction.to);
		advance(1000);
		expect(guard.verify(reduction.receipt, measure(0), agent)).toBe("denied");
		expect(guard.verify(reduction.receipt, measure(0), r.ctx)).toBe("reduced");
		expect(guard.restored(reduction.receipt, measure(5), r.ctx)).toBe(false);
		if (mode === "manual") expect(guard.stop(r.ctx)).toBe(true);
		else advance(119000);
		expect(guard.verify(reduction.receipt, measure(0), r.ctx)).toBe("restore");
		await shift(reduction.from);
		advance(1000);
		expect(guard.restored(reduction.receipt, measure(5), r.ctx)).toBe(true);
		expect(
			guard.trial({ ...input, incident: "d".repeat(64) }, agent).decision,
		).toBe("denied");
		advance(900000);
		expect(guard.trial(input, agent).decision).toBe("denied");
		expect(r.traffic.percents(binding.campId)).toEqual([5, 0, 5]);
	},
);
it("refuses healthy, ambiguous, stale, forged, unapproved or out-of-scope inputs without touching traffic", async () => {
	const { r, agent, guard, grant, trial, binding, automatic } = await fixture();
	const input = { ...trial, grant };
	for (const action of ["promote", "investigate"] as const)
		expect(
			guard.trial({ ...input, advice: { ...trial.advice, action } }, agent)
				.decision,
		).toBe("hold");
	for (const changed of [
		{ measurement: { ...trial.measurement, requests: 0 } },
		{ measurement: { ...trial.measurement, source: binding.agent } },
		{ advice: { ...trial.advice, policyDigest: "other" } },
		{ grant: { ...grant, expiresAtMs: agent.now() } },
		{ grant: { ...grant, owner: binding.agent } },
		{ grant: { ...grant, scope: "mismatch" } },
		{ windowUntilMs: agent.now() },
		{ reversalTested: false },
	])
		expect(guard.trial({ ...input, ...changed }, agent).decision).not.toBe(
			"reduce",
		);
	expect(
		createCanaryRehearsal({ ...binding, environment: "production" }).trial(
			input,
			agent,
		).decision,
	).toBe("denied");
	expect(
		createCanaryRehearsal({ ...binding, manualOnly: true }).trial(
			{ ...input, grant: automatic },
			agent,
		).decision,
	).toBe("denied");
	expect(guard.trial(input, { ...agent, tenant: "elsewhere" }).decision).toBe(
		"denied",
	);
	expect(guard.stop(agent)).toBe(false);
	expect(r.traffic.percents(binding.campId)).toEqual([5]);
});
it("halts on partition and leaves recovery to the independent operator", async () => {
	const {
		r,
		agent,
		guard,
		trial,
		binding,
		automatic,
		advance,
		measure,
		shift,
	} = await fixture();
	const input = { ...trial, grant: automatic };
	const reduction = guard.trial(input, agent);
	expect(reduction.decision).toBe("reduce");
	if (reduction.decision !== "reduce") return;
	r.traffic.throwOn.add(binding.campId);
	await expect(shift(reduction.to)).rejects.toThrow();
	advance(1000);
	expect(guard.verify(reduction.receipt, measure(5), r.ctx)).toBe("escalate");
	expect(guard.trial(input, agent).decision).toBe("denied");
	expect(r.traffic.percents(binding.campId)).toEqual([5, 0]);
});

it("escalates a telemetry blackout and requires fresh evidence through restoration", async () => {
	const { guard, trial, grant, agent, r, shift, advance, measure, binding } =
		await fixture();
	const input = { ...trial, grant };
	const reduction = guard.trial(input, agent);
	expect(reduction.decision).toBe("reduce");
	if (reduction.decision !== "reduce") return;
	const { receipt } = reduction;
	await shift(reduction.to);
	advance(1000);
	const lastGood = measure(0);
	expect(guard.verify(receipt, lastGood, r.ctx)).toBe("reduced");
	advance(30000);
	expect(guard.verify(receipt, lastGood, r.ctx)).toBe("escalate");
	expect(guard.trial(input, agent).decision).toBe("denied");
	expect(guard.restored(receipt, measure(5), r.ctx)).toBe(false);
	expect(guard.verify(receipt, measure(0), r.ctx)).toBe("restore");
	const beforeRestore = measure(5);
	await shift(reduction.from);
	advance(1000);
	expect(guard.restored(receipt, beforeRestore, r.ctx)).toBe(false);
	expect(guard.restored(receipt, { ...measure(5), requests: 0 }, r.ctx)).toBe(
		false,
	);
	expect(guard.restored(receipt, measure(5), r.ctx)).toBe(true);
	expect(guard.restored(receipt, measure(5), r.ctx)).toBe(false);
	expect(r.traffic.percents(binding.campId)).toEqual([5, 0, 5]);
});
