import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { CdContext, ReconcilerId } from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import {
	evaluateReleaseCompatibility,
	planIdentity,
	type ReleaseCompatibilityEvidence,
} from "@hobo/cd-core/promotion";
import {
	type ReleaseStepPolicy,
	releaseStepPolicyDigest,
} from "@hobo/cd-core/rollout";
import {
	createManualClock,
	createRuntimeLocalEventStore,
} from "@hobo/runtime-local";
import { afterEach, describe, expect, it } from "vitest";
import {
	type NativeDestination,
	nativeConfigurationDigest,
	reviewNativeDestination,
} from "../src/cd-native-release-bindings.js";
import {
	type NativeBinder,
	type NativeController,
	type NativeReason,
	NativeRefusal,
	type NativeSchedule,
	type NativeStep,
	runNativeRelease,
} from "../src/cd-native-release-run.js";
import { campIdOf } from "../src/cd-topology.js";

const hash = (v: string) => sha256Digest(Buffer.from(v));
const clean: (() => Promise<void>)[] = [];
afterEach(async () => {
	for (const action of clean.splice(0)) await action();
});
const destinations = [
	["feed", "publish", "available"],
	["desktop", "install", "available"],
	["apple", "assign", "pending"],
	["play", "adopt", "paused"],
	["expo", "promote", "available"],
] as const;

async function fixture(withWeb = false) {
	let at = Date.parse("2026-11-12T00:00:00Z");
	const ctx: CdContext = {
		tenant: "tenant",
		principal: { kind: "service", id: "controller" },
		now: () => at,
	};
	const dataDir = await mkdtemp(join(tmpdir(), "native-run-"));
	const open = () =>
		createRuntimeLocalEventStore({
			dataDir,
			clock: createManualClock(new Date(at).toISOString()),
		});
	let store = open();
	clean.push(async () => {
		store.close();
		await rm(dataDir, { recursive: true, force: true });
	});
	const sub = await store.claimSubscription?.({
		subscriptionId: "release",
		partitionId: "native",
		holderId: "worker",
	});
	if (!sub) throw new Error("Missing subscription");
	const campId = campIdOf("apps", "native");
	const policies = new Map<string, ReleaseStepPolicy>();
	const proofs = new Map<string, ReleaseCompatibilityEvidence>();
	const app = "checkout";
	const assignments = destinations.map(([stepId, operation]): NativeStep => {
		const memberKey =
			stepId === "feed" ? (withWeb ? "web" : "desktop") : stepId;
		const target = {
			app,
			campId,
			account: "owner",
			project: "store",
			provider: memberKey === "web" ? "netlify" : memberKey,
			resourceId: "internal",
			environment: "candidate",
		};
		const base = {
			stepId,
			target,
			predecessorId: "old",
			stateVersion: "3",
			dependencyIds: [],
		};
		const evidence: ReleaseCompatibilityEvidence = {
			...base,
			tenant: ctx.tenant,
			observedAt: at,
			expiresAt: at + 60000,
			dependencies: [
				{
					dependency: "checkout",
					supportedClients: { min: "2.3", max: "2.4" },
					oldestActiveClient: "2.3",
					proposedClient: "2.4",
					currentSchema: 10,
					proposedSchema: 11,
					migration: "expand",
					compatibilityClosed: false,
					recoverySchema: { min: 9, max: 11 },
				},
			],
		};
		proofs.set(stepId, evidence);
		const contract = evaluateReleaseCompatibility(base, evidence, ctx);
		if (!contract.ok) throw new Error("Missing compatibility");
		const policy: ReleaseStepPolicy = {
			policyDigest: hash("policy"),
			source: "native",
			revision: "2.4",
			required: true,
			independent: true,
			health: {
				kind: "probe",
				unit: "assignments",
				evidence: "available",
				minSuccessBps: 9900,
				soakMs: 0,
				maxGapMs: 500,
				maxAgeMs: 100,
				minSamples: 10,
			},
		};
		policies.set(stepId, policy);
		return {
			...base,
			memberKey,
			operation,
			targetId: hash(stepId),
			exposure: { percent: 100, unit: "assignments" },
			assurance: "identical-bytes",
			mediaType: "application/zip",
			approvalScope: "publish",
			runtime: memberKey,
			recovery: "halt",
			costMinor: 10,
			capabilityRevision: "1",
			policyVersion: releaseStepPolicyDigest(policy),
			configDigest: hash(`config-${stepId}`),
			evidenceDigests: [hash("trusted")],
			secretVersionDigests: [],
			compatibilityDigest: contract.value.compatibilityDigest,
		};
	});
	const plan = {
		tenant: ctx.tenant,
		app,
		generation: 3,
		releaseId: hash("release"),
		assignments,
		stepOrder: assignments.map((s) => s.stepId),
		currency: "USD",
		ceilingMinor: 100,
		projectedMinor: 50,
		expiresAt: at + 30000,
	};
	const input = { plan: { ...plan, planDigest: planIdentity(plan) }, policies };
	const sent: string[] = [];
	const holds = new Map<string, NativeReason>();
	let allowed = true;
	let foreign = false;
	let lose = false;
	const current = () => Promise.resolve(allowed);
	const connect = (): NativeController => ({
		store,
		tenant: ctx.tenant,
		dispatch: current,
		current,
		holds: current,
		lease: async () => ({
			campId,
			holderId: "worker",
			reconcilerId: "native" as ReconcilerId,
			expiresAtMs: Date.parse(sub.expiresAt),
			fence: sub.fenceToken,
		}),
		inspect: async (s) => {
			const compatibility = proofs.get(s.stepId);
			if (!compatibility) throw new Error("Missing proof");
			return {
				compatibility,
				originReleaseId: plan.releaseId,
				windowOpen: true,
				reservedMinor: 10,
				rollbackHeld: true,
			};
		},
	});
	const bind: NativeBinder = async (s) => {
		const reason = holds.get(s.stepId);
		if (reason) throw new NativeRefusal(reason);
		const state = destinations.find(([key]) => key === s.stepId)?.[2];
		if (!state) throw new Error("Missing destination");
		return {
			async send(ref) {
				sent.push(ref.operationId);
				if (lose) throw new Error("private-provider-error");
				return hash("receipt");
			},
			async read(operationId) {
				const windowStart = at++;
				return {
					state,
					operationId,
					requestDigest: s.configDigest,
					tenant: foreign ? "other" : ctx.tenant,
					targetId: s.targetId,
					revision: "2.4",
					observedAt: at,
					evidenceDigest: hash("proof"),
					health: [
						{
							windowStart,
							windowEnd: at,
							observedAt: at,
							stepId: s.stepId,
							targetId: s.targetId,
							revision: "2.4",
							tenant: ctx.tenant,
							source: "native",
							unit: "assignments",
							evidence: "available",
							numerator: 100,
							denominator: 100,
						},
					],
				};
			},
		};
	};
	return {
		input,
		ctx,
		sent,
		holds,
		run: (hosted?: NativeSchedule["hosted"]) =>
			runNativeRelease(
				connect(),
				bind,
				{ ...input, ...(hosted ? { hosted } : undefined) },
				ctx,
			),
		restart() {
			store.close();
			store = open();
		},
		lose() {
			lose = true;
		},
		foreign() {
			foreign = true;
		},
		revoke() {
			allowed = false;
		},
	};
}
describe("native destination journal", () => {
	it("uses one rollout journal across provider families and rejects an unknown route before either sends", async () => {
		const graph = await fixture(true);
		const calls: string[] = [];
		const hosted: NonNullable<NativeSchedule["hosted"]> = {
			stepIds: ["feed"],
			provider(step) {
				expect(step.target.provider).toBe("netlify");
				return {
					idempotent: false,
					async observe() {
						return { status: "unknown" };
					},
					async send(ref) {
						calls.push(ref.operationId);
						return hash("hosted-receipt");
					},
				};
			},
			async observe() {
				return [];
			},
		};
		for (const stepIds of [["missing"], ["feed", "feed"]]) {
			expect(await graph.run({ ...hosted, stepIds })).toMatchObject({
				ok: false,
				reasons: [{ code: "STALE_PLAN" }],
			});
		}
		expect(graph.sent).toHaveLength(0);
		const result = await graph.run(hosted);
		if (!result.ok) throw new Error("Missing mixed rollout");
		expect(result.value.destinations).toHaveLength(4);
		expect(
			result.value.destinations.every((row) => row.stepId !== "feed"),
		).toBe(true);
		expect(result.value.steps).toHaveLength(5);
		expect(graph.sent).toHaveLength(4);
		expect(calls).toHaveLength(1);
		graph.restart();
		expect((await graph.run(hosted)).ok).toBe(true);
		expect(graph.sent).toHaveLength(4);
		expect(calls).toHaveLength(1);
	});
	it("binds provider account, build and channel to the exact approved configuration", async () => {
		const f = await fixture();
		const issuerId = "a27a858c-cc74-4480-abf2-06f157adc100";
		const destination: NativeDestination = {
			type: "testflight-build",
			selection: {
				issuerId,
				teamId: "ABCDEF1234",
				appId: "128",
				bundleId: "org.example.shop",
				platform: "IOS",
				marketingVersion: "2.4",
				build: "121",
				audience: "internal",
				internalGroup: "internal",
				credentialRef: "owner://apple",
				buildId: "17",
			},
		};
		const step = f.input.plan.assignments.find((s) => s.stepId === "apple");
		if (!step) throw new Error("Apple assignment missing");
		const target = { ...step.target, account: issuerId, project: "128" };
		const approved = {
			...step,
			target,
			configDigest: nativeConfigurationDigest(destination),
		};
		expect(() =>
			reviewNativeDestination(destination, approved, "ios", "17"),
		).not.toThrow();
		expect(() =>
			reviewNativeDestination(destination, approved, "ios", "16"),
		).toThrow("WRONG_TARGET");
		expect(() =>
			reviewNativeDestination(
				destination,
				{ ...approved, target: { ...target, account: "other" } },
				"ios",
				"17",
			),
		).toThrow("WRONG_TARGET");
		expect(() =>
			reviewNativeDestination(
				destination,
				{ ...approved, target: { ...target, resourceId: "public" } },
				"ios",
				"17",
			),
		).toThrow("WRONG_TARGET");
		expect(() =>
			reviewNativeDestination(
				{
					...destination,
					selection: {
						...destination.selection,
						credentialRef: "owner://changed",
					},
				},
				approved,
				"ios",
				"17",
			),
		).toThrow("STALE_PLAN");
	});
	it("resumes a mixed release after restart without redispatch or inferred installations", async () => {
		const f = await fixture();
		const result = await f.run();
		expect(result).toMatchObject({
			ok: true,
			value: {
				state: "partial",
				destinations: destinations.map(([stepId, , state]) => ({
					stepId,
					state,
					installed: "unknown",
				})),
			},
		});
		f.restart();
		const resumed = await f.run();
		expect(resumed).toEqual(result);
		expect(f.sent).toHaveLength(destinations.length);
		expect(new Set(f.sent).size).toBe(destinations.length);
	});
	it("marks every lost reply uncertain and recovers only from the scoped observation", async () => {
		const f = await fixture();
		f.lose();
		const lost = await f.run();
		expect(lost).toMatchObject({
			ok: true,
			value: { steps: destinations.map(() => ({ status: "UNKNOWN_OUTCOME" })) },
		});
		expect(JSON.stringify(lost)).not.toContain("private-provider-error");
		f.restart();
		expect(await f.run()).toMatchObject({
			ok: true,
			value: {
				state: "partial",
				destinations: destinations.map(([stepId, , state]) => ({
					stepId,
					state,
				})),
			},
		});
		expect(f.sent).toHaveLength(destinations.length);
	});
	it("blocks only unsupported members and refuses revoked or changed plans before another write", async () => {
		const f = await fixture();
		f.holds.set("desktop", "UNSUPPORTED");
		f.holds.set("apple", "WRONG_TARGET");
		f.holds.set("expo", "INCOMPATIBLE");
		f.holds.set("play", "UNTRUSTED_PUBLISHER");
		const first = await f.run();
		expect(first).toMatchObject({
			ok: true,
			value: {
				state: "partial",
				destinations: [
					{ state: "available" },
					{ reason: "UNSUPPORTED" },
					{ reason: "WRONG_TARGET" },
					{ reason: "UNTRUSTED_PUBLISHER" },
					{ reason: "INCOMPATIBLE" },
				],
			},
		});
		f.holds.clear();
		f.revoke();
		await f.run();
		expect(f.sent).toHaveLength(1);
		f.input.plan.generation++;
		expect(await f.run()).toMatchObject({
			ok: false,
			reasons: [{ code: "STALE_PLAN" }],
		});
	});
	it("does not reconcile an interrupted receipt to another tenant's evidence", async () => {
		const f = await fixture();
		f.lose();
		await f.run();
		f.foreign();
		f.restart();
		expect(await f.run()).toMatchObject({
			ok: true,
			value: {
				destinations: destinations.map(() => ({
					state: "unknown",
					reason: "INSUFFICIENT_EVIDENCE",
				})),
			},
		});
		expect(f.sent).toHaveLength(destinations.length);
	});
});
