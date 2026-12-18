import { isDeepStrictEqual } from "node:util";
import type { JsonObject } from "@hobo/core";
import {
	containsProviderCredential,
	EMBEDDED_ACCESS_CREDENTIAL,
} from "@hobo/secrets-locators/credential-patterns";
import type { ReleaseRecord } from "../_generated/cd_pb.js";
import { parseDigest, sha256Digest } from "../artifacts/digest.js";
import { canonicalJson } from "../freight/canonical.js";
import { isJsonObject, jsonOf } from "../freight/json.js";
import { refuse } from "../freight/reasons.js";
import { parseRelease, releaseId } from "../freight/release.js";
import {
	evaluateReleaseCapability,
	type ReleaseCapabilityProbe,
	type ReleaseCapabilityRequest,
} from "../placement/release-capability.js";
import type { CdContext, Digest, Outcome } from "../ports.js";

export type ReleasePlanAssignment = Omit<ReleaseCapabilityRequest, "member"> &
	Readonly<{
		stepId: string;
		memberKey: string;
		predecessorId: string;
		stateVersion: string;
		dependencyIds: readonly string[];
		costMinor: number;
		configDigest: Digest;
		secretVersionDigests: readonly Digest[];
		evidenceDigests: readonly Digest[];
		policyVersion: Digest;
		compatibilityDigest: Digest;
	}>;
export type ReleasePlanInput = Readonly<{
	release: ReleaseRecord;
	generation: number;
	expiresAt: number;
	currency: string;
	ceilingMinor: number;
	assignments: readonly (ReleasePlanAssignment & {
		probe: ReleaseCapabilityProbe;
	})[];
	stepOrder: readonly string[];
}>;
export type ReviewedPlan = Readonly<{
	tenant: string;
	app: string;
	releaseId: string;
	generation: number;
	expiresAt: number;
	currency: string;
	ceilingMinor: number;
	projectedMinor: number;
	assignments: readonly (ReleasePlanAssignment & {
		capabilityRevision: string;
		targetId: Digest;
	})[];
	stepOrder: readonly string[];
	planDigest: Digest;
}>;
const hash = (text: string) => sha256Digest(new TextEncoder().encode(text));
const encode = <T>(input: T) => {
	const data = jsonOf(input);
	if (!data) throw new Error("Unrepresentable plan");
	return canonicalJson(data);
};
const invalid = () =>
	refuse(
		"INCOMPATIBLE",
		"Plan contains unsafe or incomplete fields",
		"Resolve the complete release, target, evidence and budget before planning",
	);
const stale = () =>
	refuse(
		"STALE_PLAN",
		"Reviewed release, policy or target generation has changed",
		"Refresh the exact destination state and request independent review",
	);
const ordinal = (left: string, right: string) =>
	left < right ? -1 : left > right ? 1 : 0;
const validText = (s: string) =>
	!!s.trim() &&
	s.length <= 512 &&
	!/[\r\n\t]/u.test(s) &&
	!containsProviderCredential(s) &&
	!EMBEDDED_ACCESS_CREDENTIAL.test(s);
const validAmount = (n: number) => Number.isSafeInteger(n) && n >= 0;
export function planIdentity<T>(plan: T) {
	return hash(`hobo.plan.v1\n${encode(plan)}`);
}
export function releaseTargetId(target: ReleasePlanAssignment["target"]) {
	return hash(`hobo.target.v1\n${encode(target)}`);
}
export function hasReviewedIdentity(plan: ReviewedPlan) {
	try {
		const { planDigest, ...snapshot } = plan;
		return planIdentity(snapshot) === planDigest;
	} catch {
		return false;
	}
}
export function inspectReleasePlan(
	input: ReleasePlanInput,
	ctx: CdContext,
): Outcome<ReviewedPlan> {
	const parsed = parseRelease(input.release);
	if (!parsed.ok) return parsed;
	const release = parsed.value;
	const { expiresAt, currency, ceilingMinor, generation, stepOrder } = input;
	if (
		!validText(ctx.tenant) ||
		!validAmount(generation) ||
		!validAmount(ceilingMinor) ||
		!/^[A-Z]{3}$/.test(currency) ||
		!Number.isSafeInteger(expiresAt) ||
		expiresAt <= ctx.now()
	)
		return invalid();
	const ordinals = new Map(stepOrder.map((id, i) => [id, i]));
	if (
		!stepOrder.length ||
		stepOrder.length > 1024 ||
		ordinals.size !== stepOrder.length ||
		input.assignments.length !== stepOrder.length
	)
		return invalid();
	const members = new Map(release.members.map((m) => [m.key, m]));
	const seen = new Set<string>();
	const assignments: ReviewedPlan["assignments"][number][] = [];
	let projectedMinor = 0;
	for (const a of input.assignments) {
		const {
			target,
			memberKey,
			operation,
			stepId,
			dependencyIds,
			predecessorId,
			stateVersion,
			configDigest,
			policyVersion,
			compatibilityDigest,
			costMinor,
			approvalScope,
			mediaType,
			runtime,
			assurance,
			recovery,
		} = a;
		const member = members.get(memberKey);
		const at = ordinals.get(stepId);
		if (
			!member ||
			at === undefined ||
			seen.has(stepId) ||
			target.app !== release.app ||
			!validAmount(costMinor)
		)
			return invalid();
		if (
			new Set(dependencyIds).size !== dependencyIds.length ||
			dependencyIds.some((id) => (ordinals.get(id) ?? Infinity) >= at)
		)
			return invalid();
		seen.add(stepId);
		if (
			!a.evidenceDigests.length ||
			a.evidenceDigests.length > 64 ||
			a.secretVersionDigests.length > 256 ||
			![
				...a.evidenceDigests,
				...a.secretVersionDigests,
				configDigest,
				policyVersion,
				compatibilityDigest,
			].every((d) => parseDigest(d))
		)
			return invalid();
		const capability = evaluateReleaseCapability(
			{ ...a, member },
			a.probe,
			ctx,
		);
		if (capability.state !== "eligible")
			return refuse(
				capability.reason,
				"Destination cannot execute this step",
				capability.remediation,
			);
		const capabilityRevision = capability.capabilityRevision;
		const { app, campId, provider, account, project, resourceId, environment } =
			target;
		const pinned = Object.freeze({
			app,
			campId,
			provider,
			account,
			project,
			resourceId,
			environment,
		});
		if (
			![
				...Object.values(pinned),
				approvalScope,
				predecessorId,
				stateVersion,
				stepId,
				mediaType,
				runtime,
				capabilityRevision,
			].every(validText)
		)
			return invalid();
		const targetId = releaseTargetId(pinned);
		projectedMinor += costMinor;
		if (!validAmount(projectedMinor) || projectedMinor > ceilingMinor)
			return refuse(
				"BUDGET_EXCEEDED",
				"Projected cost exceeds the approved ceiling",
				"Review cost and request a new budget",
			);
		assignments.push(
			Object.freeze({
				stepId,
				memberKey,
				target: pinned,
				targetId,
				operation,
				capabilityRevision,
				approvalScope,
				predecessorId,
				stateVersion,
				configDigest,
				policyVersion,
				compatibilityDigest,
				mediaType,
				runtime,
				assurance,
				recovery,
				costMinor,
				exposure: Object.freeze({
					unit: a.exposure.unit,
					percent: a.exposure.percent,
				}),
				dependencyIds: Object.freeze([...dependencyIds].sort(ordinal)),
				secretVersionDigests: Object.freeze(
					[...new Set(a.secretVersionDigests)].sort(ordinal),
				),
				evidenceDigests: Object.freeze(
					[...new Set(a.evidenceDigests)].sort(ordinal),
				),
			}),
		);
	}
	assignments.sort((a, b) => ordinal(a.stepId, b.stepId));
	const snapshot = Object.freeze({
		tenant: ctx.tenant,
		app: release.app,
		releaseId: releaseId(release),
		expiresAt,
		currency,
		ceilingMinor,
		generation,
		projectedMinor,
		assignments: Object.freeze(assignments),
		stepOrder: Object.freeze([...stepOrder]),
	});
	return {
		ok: true,
		value: Object.freeze({ ...snapshot, planDigest: planIdentity(snapshot) }),
	};
}
export function explainReleasePlan(plan: ReviewedPlan): readonly string[] {
	return plan.assignments.map((a) =>
		[
			a.stepId,
			a.memberKey,
			a.operation,
			`${a.target.provider}/${a.target.account}/${a.target.project}/${a.target.resourceId}`,
			a.target.campId,
			a.target.environment,
			`from ${a.predecessorId} at ${a.stateVersion}`,
			`to ${plan.releaseId}`,
			`${a.exposure.percent}% ${a.exposure.unit}`,
			`approval ${a.approvalScope}`,
			`recovery ${a.recovery}`,
			`${a.costMinor} ${plan.currency} minor units`,
		].join(" · "),
	);
}
export function recheckReleasePlan(
	reviewed: ReviewedPlan,
	current: ReleasePlanInput,
	ctx: CdContext,
): Outcome<ReviewedPlan> {
	const { planDigest } = reviewed;
	if (
		ctx.tenant !== reviewed.tenant ||
		ctx.now() >= reviewed.expiresAt ||
		!hasReviewedIdentity(reviewed)
	)
		return stale();
	const live = inspectReleasePlan(current, ctx);
	return live.ok && live.value.planDigest === planDigest ? live : stale();
}
export interface ReleasePlanAuthority {
	refresh(reviewed: ReviewedPlan, ctx: CdContext): Promise<ReleasePlanInput>;
	approved(plan: ReviewedPlan, ctx: CdContext): Promise<boolean>;
	claim(
		plan: ReviewedPlan,
		ctx: CdContext,
	): Promise<Readonly<{ accepted: boolean; generation: number }>>;
}
export async function acceptReleasePlan(
	reviewed: ReviewedPlan,
	authority: ReleasePlanAuthority,
	ctx: CdContext,
): Promise<Outcome<ReviewedPlan>> {
	if (ctx.tenant !== reviewed.tenant || ctx.now() >= reviewed.expiresAt)
		return stale();
	const live = recheckReleasePlan(
		reviewed,
		await authority.refresh(reviewed, ctx),
		ctx,
	);
	if (!live.ok) return live;
	if (!(await authority.approved(live.value, ctx)))
		return refuse(
			"APPROVAL_REQUIRED",
			"No active independent approval for this plan",
			"Review the frozen plan before dispatch",
		);
	if (ctx.now() >= live.value.expiresAt) return stale();
	ctx.signal?.throwIfAborted();
	const { accepted, generation } = await authority.claim(live.value, ctx);
	if (!accepted)
		return refuse(
			"CONFLICT",
			`Target state version is now ${generation}`,
			"Re-read and review the current version",
		);
	return live;
}

export const releaseGenerationStream = (tenant: string, app: string) =>
	`cd-release-generation-${hash(encode([tenant, app]))}`;
export function createPlanGeneration(
	store: Pick<import("@hobo/core").DurableEventStore, "read" | "append">,
	tenant: string,
	app: string,
) {
	const stream = releaseGenerationStream(tenant, app);
	async function head() {
		let generation = 0;
		let data: JsonObject | undefined;
		for await (const event of store.read(stream)) {
			if (
				event.tenant !== tenant ||
				event.type !== "release.PlanAccepted" ||
				event.v !== 1 ||
				event.seq !== generation + 1
			)
				throw new Error("Invalid release generation");
			generation = event.seq;
			data = isJsonObject(event.data) ? event.data : undefined;
		}
		return { generation, data };
	}
	async function current() {
		return (await head()).generation;
	}
	async function accepted(plan: ReviewedPlan) {
		if (
			plan.tenant !== tenant ||
			plan.app !== app ||
			!hasReviewedIdentity(plan)
		)
			return false;
		const { generation, data } = await head();
		return (
			generation === plan.generation + 1 &&
			!!data &&
			data.generation === generation &&
			data.planDigest === plan.planDigest &&
			data.releaseId === plan.releaseId &&
			isDeepStrictEqual(data.plan, plan)
		);
	}
	async function claim(plan: ReviewedPlan, ctx: CdContext) {
		if (
			plan.app !== app ||
			plan.tenant !== tenant ||
			ctx.tenant !== tenant ||
			ctx.now() >= plan.expiresAt
		)
			return { accepted: false, generation: plan.generation };
		const { planDigest } = plan;
		if (!hasReviewedIdentity(plan))
			return { accepted: false, generation: plan.generation };
		ctx.signal?.throwIfAborted();
		try {
			const result = await store.append(
				stream,
				[
					{
						type: "release.PlanAccepted",
						data: {
							planDigest,
							releaseId: plan.releaseId,
							plan,
							generation: plan.generation + 1,
						},
						meta: { idempotencyKey: hash(encode([tenant, app, planDigest])) },
					},
				],
				{ expectedSeq: plan.generation, tenant, actor: ctx.principal },
			);
			return {
				accepted: result.appended.length === 1,
				generation: await current(),
			};
		} catch (error) {
			const observed = await current();
			if (observed === plan.generation) throw error;
			return { accepted: false, generation: observed };
		}
	}
	return { current, claim, accepted };
}
