import { describe, expect, it } from "vitest";
import { isJsonObject } from "../../src/freight/json.js";
import { evaluateReleaseCompatibility } from "../../src/promotion/release-compatibility.js";
import { planIdentity } from "../../src/promotion/release-plan.js";
import {
	type ReleaseStepPolicy,
	releaseRolloutStream,
	releaseStepPolicyDigest,
} from "../../src/rollout/release-controller.js";
import {
	type RecoveryPorts,
	recoverRelease,
	recoveryTriggerDigest,
} from "../../src/rollout/release-recovery.js";
import { digestOf } from "../freight/fakes.js";
import { releaseFixture } from "./release-fixture.js";

async function incident(halt = false, moved = false) {
	const f = await releaseFixture(true, halt && !moved ? "halt" : "restore");
	f.faults.add("second");
	const progress = await f.run();
	expect(progress.steps.map((s) => s.status)).toEqual([
		"READY",
		"HEALTH_BREACH",
		"DEPENDENCY",
	]);
	expect(f.sent).toEqual(["first", "second"]);
	const failed = f.plan.assignments[1];
	if (!failed) throw new Error("Missing failed stage");
	let triggerId = "";
	for await (const event of f.ports.store.read(releaseRolloutStream(f.plan))) {
		if (isJsonObject(event.data) && event.data.status === "HEALTH_BREACH")
			triggerId = event.id;
	}
	expect(triggerId).toBeTruthy();
	const inverse = halt ? "halt" : "restore";
	const original = f.plan;
	if (moved) Object.assign(failed, { recovery: inverse });
	const trigger = recoveryTriggerDigest(original, "second", triggerId);
	const policy: ReleaseStepPolicy = {
		required: true,
		independent: false,
		revision: halt ? "new" : "old",
		source: "traffic",
		policyDigest: digestOf("policy"),
		health: {
			kind: "probe",
			unit: "requests",
			evidence: "serving",
			maxAgeMs: 100,
			maxGapMs: 100,
			minSamples: 20,
			minSuccessBps: 9900,
			soakMs: 0,
		},
	};
	const proof = (await f.ports.inspect(failed, f.ctx)).compatibility;
	if (!proof) throw new Error("Missing evidence");
	const compatibility = {
		...proof,
		stepId: "recovery",
		predecessorId: "new",
		stateVersion: "v8",
	};
	const candidate = {
		...failed,
		stepId: "recovery",
		operation: inverse,
		predecessorId: "new",
		stateVersion: "v8",
		policyVersion: releaseStepPolicyDigest(policy),
		dependencyIds: [],
		evidenceDigests: [trigger, digestOf("healthy")],
	};
	const checked = evaluateReleaseCompatibility(candidate, compatibility, f.ctx);
	if (!checked.ok) throw new Error("Missing compatibility");
	const step = {
		...candidate,
		compatibilityDigest: checked.value.compatibilityDigest,
	};
	const { planDigest: _digest, ...reviewed } = original;
	const snapshot = {
		...reviewed,
		projectedMinor: step.costMinor,
		generation: 4,
		assignments: [step],
		stepOrder: ["recovery"],
	};
	const recovery = { ...snapshot, planDigest: planIdentity(snapshot) };
	const input = {
		original,
		failedStepId: "second",
		triggerId,
		recovery,
		policy,
	};
	const lease = await f.ports.lease(step, f.ctx);
	const state = {
		revision: "new",
		version: "v8",
		calls: 0,
		trusted: true,
		available: true,
		immutable: true,
		healthy: true,
		halted: false,
		lost: false,
		allowed: true,
	};
	const deps: RecoveryPorts = {
		store: f.ports.store,
		tenant: f.ctx.tenant,
		authorize: async (r) => state.allowed && r.action === "recover",
		holds: async () => true,
		candidates: async () => [
			{
				tenant: f.ctx.tenant,
				targetId: step.targetId,
				revision: "old",
				healthyAt: f.time.now() - 100,
				healthProof: digestOf("healthy"),
				signerValid: state.trusted,
				subject: {
					kind: "revision",
					revision: "old",
					immutable: state.immutable,
					availableUntil: f.time.now() + (state.available ? 100 : 0),
				},
			},
		],
		inspect: async () => ({
			targetId: step.targetId,
			revision: state.revision,
			stateVersion: state.version,
			halted: state.halted,
			compatibility,
		}),
		provider: (_step, expected) => ({
			idempotent: true,
			send: async () => {
				expect(expected).toBe("v8");
				state.calls++;
				state.version = "v9";
				if (halt) state.halted = true;
				else state.revision = "old";
				if (state.lost) throw new Error("reply interrupted");
				return digestOf("receipt");
			},
			observe: async () =>
				state.calls
					? { status: "accepted", evidenceDigest: digestOf("receipt") }
					: { status: "unknown" },
		}),
		observations: async () => {
			const windowStart = f.time.now();
			f.time.advance(1);
			return [
				{
					tenant: f.ctx.tenant,
					targetId: step.targetId,
					stepId: step.stepId,
					revision: state.revision,
					source: "traffic",
					unit: "requests",
					observedAt: f.time.now(),
					windowStart,
					windowEnd: f.time.now(),
					evidence: "serving",
					numerator: state.healthy ? 100 : 0,
					denominator: 100,
				},
			];
		},
	};
	const run = () => recoverRelease(deps, input, lease, f.ctx);
	return { deps, input, run, state };
}
describe("recovery from an observed release breach", () => {
	it("restores the pinned healthy predecessor exactly once after a 25% breach and lost response", async () => {
		const { run, state } = await incident();
		state.lost = true;
		expect(await run()).toMatchObject({ value: { state: "uncertain" } });
		expect(await run()).toMatchObject({
			value: {
				state: "recovered",
				installedClients: "unchanged",
				databaseRestored: false,
			},
		});
		expect(await run()).toMatchObject({ value: { state: "recovered" } });
		expect(state.calls).toBe(1);
	});
	it("halts without claiming installed clients reverted", async () => {
		const { run, state } = await incident(true);
		expect(await run()).toMatchObject({
			value: { state: "halted", installedClients: "unchanged" },
		});
		expect(state.revision).toBe("new");
		expect(state.calls).toBe(1);
	});
	it("refuses changed inverses and changed recovery targets under approved digests", async () => {
		const moved = await incident(true, true);
		expect((await moved.run()).ok).toBe(false);
		expect(moved.state.calls).toBe(0);
		const { run, state, input } = await incident();
		const inverse = input.recovery.assignments[0];
		if (!inverse) throw new Error("Missing review");
		Object.assign(inverse, {
			target: { ...inverse.target, resourceId: "other" },
		});
		expect((await run()).ok).toBe(false);
		expect(state.calls).toBe(0);
	});
	it("does not recursively compensate an unhealthy replacement", async () => {
		const { run, state } = await incident();
		state.healthy = false;
		expect(await run()).toMatchObject({ value: { state: "failed" } });
		expect(await run()).toMatchObject({ value: { state: "failed" } });
		expect(state.calls).toBe(1);
	});
	it.each([
		{ version: "moved" },
		{ immutable: false },
		{ available: false },
		{ trusted: false },
		{ allowed: false },
	])("refuses drift or unavailable recovery %j", async (patch) => {
		const { run, state } = await incident();
		Object.assign(state, patch);
		expect((await run()).ok).toBe(false);
		expect(state.calls).toBe(0);
	});
	it("rechecks schema evidence before calling the provider", async () => {
		const { run, deps, state } = await incident();
		const inspect = deps.inspect;
		deps.inspect = async (s, ctx) => {
			const live = await inspect(s, ctx);
			return {
				...live,
				compatibility: { ...live.compatibility, dependencies: [] },
			};
		};
		expect((await run()).ok).toBe(false);
		expect(state.calls).toBe(0);
	});
});
