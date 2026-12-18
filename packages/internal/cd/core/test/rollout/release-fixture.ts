import {
	evaluateReleaseCompatibility,
	type ReleaseCompatibilityEvidence,
} from "../../src/promotion/release-compatibility.js";
import {
	planIdentity,
	type ReviewedPlan,
} from "../../src/promotion/release-plan.js";
import {
	createReleaseController,
	type ReleaseControllerPorts,
	type ReleaseStepPolicy,
	releaseStepPolicyDigest,
} from "../../src/rollout/release-controller.js";
import { context, digestOf } from "../freight/fakes.js";
import {
	asCamp,
	asReconciler,
	createClock,
	createJournal,
} from "../journal.js";

type Step = ReviewedPlan["assignments"][number];
export async function releaseFixture(
	canary = false,
	recovery: Step["recovery"] = "restore",
	tenant?: string,
) {
	const time = createClock();
	const ctx = tenant ? { ...context(time.now), tenant } : context(time.now);
	const store = createJournal(time, "reconcile");
	const subscription = await store.claimSubscription?.({
		holderId: "owner",
		subscriptionId: "release",
		partitionId: "east",
	});
	if (!subscription) throw new Error("Missing lease");
	const policies = new Map<string, ReleaseStepPolicy>();
	const proofs = new Map<string, ReleaseCompatibilityEvidence>();
	const sent: string[] = [];
	const blocked = new Set<string>();
	const faults = new Set<string>();
	const waiting = new Set<string>();
	function step(stepId: string, dependencyIds: string[], percent = 100): Step {
		const app = "checkout";
		const memberKey = canary ? "web" : stepId;
		const mobile = stepId === "ios" || stepId === "android";
		const unit = mobile ? "assignments" : "requests";
		const target = {
			app,
			campId: "east",
			project: "site",
			account: "a",
			resourceId: memberKey,
			provider: "provider",
			environment: "production",
		};
		const base = {
			stepId,
			dependencyIds,
			target,
			predecessorId: "old",
			stateVersion: "v4",
		};
		const compatibility: ReleaseCompatibilityEvidence = {
			...base,
			tenant: ctx.tenant,
			observedAt: time.now(),
			expiresAt: time.now() + 60000,
			dependencies: (dependencyIds.length ? dependencyIds : ["checkout"]).map(
				(dependency) => ({
					dependency,
					supportedClients: { min: "2.3", max: "2.4" },
					oldestActiveClient: "2.3",
					proposedClient: "2.4",
					currentSchema: 10,
					proposedSchema: 11,
					migration: "expand",
					compatibilityClosed: false,
					recoverySchema: { min: 9, max: 11 },
				}),
			),
		};
		proofs.set(stepId, compatibility);
		const contract = evaluateReleaseCompatibility(base, compatibility, ctx);
		if (!contract.ok) throw new Error("Invalid proof");
		const window = { soakMs: 0, maxGapMs: 500, maxAgeMs: 100, minSamples: 10 };
		const policy: ReleaseStepPolicy = {
			policyDigest: digestOf("policy"),
			source: "traffic",
			revision: "new",
			required: stepId !== "android",
			independent: mobile,
			health: canary
				? {
						...window,
						kind: "request-canary",
						stableRevision: "old",
						maxErrorBps: 100,
						maxRegressionBps: 50,
					}
				: {
						...window,
						kind: "probe",
						unit,
						evidence: mobile ? "available" : "serving",
						minSuccessBps: 9900,
					},
		};
		policies.set(stepId, policy);
		return {
			...base,
			memberKey,
			targetId: digestOf(memberKey),
			operation: canary ? "shift" : "activate",
			exposure: { unit, percent },
			assurance: "identical-bytes",
			mediaType: "application/zip",
			approvalScope: "publish",
			runtime: "static",
			recovery,
			costMinor: 10,
			capabilityRevision: "1",
			policyVersion: releaseStepPolicyDigest(policy),
			configDigest: digestOf(stepId),
			evidenceDigests: [digestOf("trusted")],
			secretVersionDigests: [],
			compatibilityDigest: contract.value.compatibilityDigest,
		};
	}
	const assignments = canary
		? [
				step("first", [], 5),
				step("second", ["first"], 25),
				step("last", ["second"]),
			]
		: [
				step("api", []),
				step("web", ["api"]),
				step("ios", ["api"]),
				step("android", ["api"]),
			];
	const snapshot = {
		tenant: ctx.tenant,
		app: "checkout",
		releaseId: digestOf("release"),
		generation: 3,
		ceilingMinor: 100,
		currency: "USD",
		projectedMinor: assignments.length * 10,
		assignments,
		stepOrder: assignments.map((s) => s.stepId),
		expiresAt: time.now() + 10000,
	};
	const plan: ReviewedPlan = {
		...snapshot,
		planDigest: planIdentity(snapshot),
	};
	const ports: ReleaseControllerPorts = {
		tenant: ctx.tenant,
		store,
		current: async () => true,
		dispatch: async () => true,
		lease: async () => ({
			reconcilerId: asReconciler("worker"),
			holderId: "owner",
			campId: asCamp("east"),
			expiresAtMs: Date.parse(subscription.expiresAt),
			fence: subscription.fenceToken,
		}),
		holds: async () => true,
		inspect: async (s) => {
			const compatibility = proofs.get(s.stepId);
			if (!compatibility) throw new Error("Missing proof");
			return {
				originReleaseId: blocked.has(s.stepId) ? "other" : plan.releaseId,
				windowOpen: true,
				rollbackHeld: true,
				reservedMinor: 10,
				compatibility,
			};
		},
		provider: (s) => ({
			idempotent: true,
			observe: async () => ({ status: "unknown" }),
			send: async () => {
				sent.push(s.stepId);
				return digestOf(s.stepId);
			},
		}),
		observe: async (s) => {
			if (waiting.has(s.stepId)) return [];
			const windowStart = time.now();
			time.advance(1);
			const window = { windowStart, windowEnd: time.now(), denominator: 100 };
			return [
				{
					...window,
					tenant: ctx.tenant,
					stepId: s.stepId,
					targetId: s.targetId,
					source: "traffic",
					revision: "new",
					observedAt: time.now(),
					unit: s.exposure.unit,
					evidence: s.exposure.unit === "assignments" ? "available" : "serving",
					numerator: faults.has(s.stepId) ? 10 : canary ? 0 : 100,
					baseline: { ...window, numerator: 0, revision: "old" },
				},
			];
		},
	};
	const run = async () => {
		const result = await createReleaseController(ports).advance(
			plan,
			policies,
			ctx,
		);
		if (!result.ok) throw new Error(JSON.stringify(result.reasons));
		return result.value;
	};
	return {
		plan,
		ctx,
		ports,
		time,
		run,
		sent,
		waiting,
		faults,
		blocked,
		policies,
	};
}
