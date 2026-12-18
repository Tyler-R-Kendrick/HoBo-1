import type { CdContext, Digest, Outcome } from "@hobo/cd-core";
import { sha256Digest } from "@hobo/cd-core/artifacts";
import { parseRelease } from "@hobo/cd-core/freight";
import type { ReleaseCapability } from "@hobo/cd-core/placement";
import {
	evaluateReleaseCompatibility,
	inspectReleasePlan,
	type ReleaseCompatibilityEvidence,
	type ReleasePlanInput,
} from "@hobo/cd-core/promotion";
import {
	type ReleaseStepPolicy,
	releaseStepPolicyDigest,
} from "@hobo/cd-core/rollout";
export const digest = (text: string) => sha256Digest(Buffer.from(text));
export const stable = digest("checkout api 2.3.0");
export const next = digest("checkout api 2.4.0");
const web = digest("checkout web 2.4.0");
export const t0 = Date.UTC(2026, 11, 1);
export function checked<T>(result: Outcome<T>): T {
	if (!result.ok) throw new Error(JSON.stringify(result.reasons));
	return result.value;
}
type Role = "web" | "stage" | "api" | "ios" | "android";
type Assignment = ReleasePlanInput["assignments"][number];
const releases = {
	web: { type: "static", entry: "index.html", os: "portable", content: web },
	api: { type: "oci", entry: "", os: "linux", content: next },
	stage: {
		type: "staged",
		entry: "",
		os: "portable",
		revision: {
			provider: "vercel",
			project: "shop",
			account: "acme",
			id: "dpl_240",
		},
	},
	android: {
		type: "android",
		entry: "",
		os: "android",
		revision: { provider: "play", project: "shop", account: "acme", id: "240" },
	},
	ios: {
		type: "ios",
		entry: "",
		os: "ios",
		revision: {
			provider: "apple",
			project: "shop",
			account: "acme",
			id: "build-240",
		},
	},
} as const;
const approvals = { tenant: "north", app: "checkout", expiresAt: t0 + 3600000 };
const app = approvals.app;
export function incidentPlan(
	ctx: CdContext,
	recovery?: { member: "api" | "android"; trigger: Digest; generation: number },
) {
	const restoring = recovery?.member === "api";
	const members = Object.entries(releases).map(([key, raw]) => ({
		key,
		...raw,
		arch: "universal",
		...(restoring && key === "api" ? { content: stable } : undefined),
	}));
	const release = checked(
		parseRelease(
			JSON.stringify({
				v: 1,
				app,
				version: restoring ? "2.3.0" : "2.4.0",
				members: restoring ? members.filter((m) => m.key === "api") : members,
			}),
		),
	);
	const policies = new Map<string, ReleaseStepPolicy>();
	const proofs = new Map<string, ReleaseCompatibilityEvidence>();
	function assignment(
		memberKey: Role,
		stepId: string,
		dependencyIds: string[] = [],
		percent = 100,
	): Assignment {
		const raw = releases[memberKey];
		const provider =
			"revision" in raw
				? raw.revision.provider
				: memberKey === "web"
					? "managed"
					: "cluster";
		const mobile = memberKey === "android" || memberKey === "ios";
		const unit = mobile ? "assignments" : "requests";
		const target = {
			app,
			campId: "east/shop",
			project: "shop",
			account: "acme",
			resourceId: memberKey,
			provider,
			environment: "internal",
		};
		const proposed = "revision" in raw ? raw.revision.id : raw.content;
		const predecessorId = recovery
			? proposed
			: memberKey === "api"
				? stable
				: "2.3.0";
		const stateVersion = recovery ? "after" : "before";
		const base = { stepId, dependencyIds, target, predecessorId, stateVersion };
		const compatibility: ReleaseCompatibilityEvidence = {
			...base,
			tenant: ctx.tenant,
			observedAt: t0,
			expiresAt: approvals.expiresAt,
			dependencies: (dependencyIds.length ? dependencyIds : ["checkout"]).map(
				(dependency) => ({
					dependency,
					supportedClients: { min: "2.3.0", max: "2.4.0" },
					oldestActiveClient: "2.3.0",
					proposedClient: "2.4.0",
					currentSchema: 10,
					proposedSchema: 11,
					migration: "expand",
					compatibilityClosed: false,
					recoverySchema: { min: 9, max: 11 },
				}),
			),
		};
		const { compatibilityDigest } = checked(
			evaluateReleaseCompatibility(base, compatibility, ctx),
		);
		proofs.set(stepId, compatibility);
		const window = {
			soakMs: 0,
			maxGapMs: 90000,
			maxAgeMs: 90000,
			minSamples: 10,
		};
		const policy: ReleaseStepPolicy = {
			source: mobile ? "distribution" : "probe",
			required: !mobile,
			independent: mobile,
			policyDigest: digest("fixed-policy"),
			revision: restoring ? stable : proposed,
			health:
				memberKey === "api" && !restoring
					? {
							...window,
							kind: "request-canary",
							stableRevision: stable,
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
		const action: ReleaseCapability = {
			operation: recovery
				? restoring
					? "shift-back"
					: "halt"
				: memberKey === "api"
					? "shift"
					: mobile
						? "assign"
						: memberKey === "stage"
							? "promote"
							: "activate",
			type: raw.type,
			os: raw.os,
			arch: "universal",
			subject: "revision" in raw ? "revision" : "content",
			unit,
			percentages: [percent],
			assurance: "revision" in raw ? "provider-revision" : "identical-bytes",
			approvalScope: "internal",
			recovery: mobile
				? "halt"
				: memberKey === "api"
					? "shift-back"
					: "restore",
			mediaType:
				memberKey === "api"
					? "application/vnd.oci.image.manifest.v1+json"
					: "application/octet-stream",
			runtime: raw.type,
		};
		return {
			...base,
			memberKey,
			operation: action.operation,
			exposure: { unit, percent },
			approvalScope: action.approvalScope,
			recovery: action.recovery,
			mediaType: action.mediaType,
			runtime: action.runtime,
			assurance: "revision" in raw ? "provider-revision" : "identical-bytes",
			costMinor: 1,
			configDigest: digest(stepId),
			secretVersionDigests: [],
			evidenceDigests: recovery
				? [recovery.trigger, digest("verified-2.3.0")]
				: [digest("signed")],
			compatibilityDigest,
			policyVersion: releaseStepPolicyDigest(policy),
			probe: {
				tenant: ctx.tenant,
				target,
				revision: "1",
				observedAt: t0,
				expiresAt: approvals.expiresAt,
				actions: [action],
			},
		};
	}
	const assignments = recovery
		? [assignment(recovery.member, restoring ? "restore-api" : "halt-play")]
		: [
				assignment("api", "api-5", [], 5),
				assignment("web", "web", ["api-5"]),
				assignment("stage", "stage", ["api-5"]),
				assignment("ios", "ios", ["api-5"]),
				assignment("android", "android", ["api-5"]),
				assignment("api", "api-25", ["api-5"], 25),
				assignment("api", "api-100", ["api-25"]),
			];
	const input: ReleasePlanInput = {
		release,
		generation: recovery?.generation ?? 0,
		currency: "USD",
		ceilingMinor: 10,
		assignments,
		stepOrder: assignments.map((s) => s.stepId),
		expiresAt: approvals.expiresAt,
	};
	return {
		input,
		plan: checked(inspectReleasePlan(input, ctx)),
		proofs,
		policies,
	};
}
