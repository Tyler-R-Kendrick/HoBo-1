import { parseDigest } from "../artifacts/digest.js";
import type { ReleaseAuthorityDeps } from "../authz/release.js";
import type { CdContext, Digest } from "../ports.js";
import { digestOf, isText } from "../promotion/journal.js";
import {
	inspectReleasePlan,
	type ReleasePlanInput,
} from "../promotion/release-plan.js";
import type {
	ReleaseActionReason,
	ReleaseActionRequest,
	ReleaseActionSubject,
} from "./release-actions.js";
import type { ReleaseReadDetails } from "./release-views.js";

type Snapshot = Readonly<{
	current: ReleasePlanInput;
	observed: NonNullable<ReleaseReadDetails["observed"]>;
	pendingApprovals: number;
	promotions: readonly Digest[];
}>;
export interface ReleaseProposalReads {
	mayRead(subject: ReleaseActionSubject, ctx: CdContext): Promise<boolean>;
	snapshot(
		subject: ReleaseActionSubject,
		ctx: CdContext,
	): Promise<Snapshot | undefined>;
	evidence: ReleaseAuthorityDeps["evidence"];
}
export function refuseProposal(reason: ReleaseActionReason) {
	return { ok: false, reason } as const;
}

export async function readProposal(
	ports: ReleaseProposalReads | undefined,
	request: Extract<ReleaseActionRequest, { verb: "propose" }>,
	subject: ReleaseActionSubject,
	ctx: CdContext,
) {
	if (!ports) return refuseProposal("INSUFFICIENT_EVIDENCE");
	if (ctx.signal?.aborted || (await ports.mayRead(subject, ctx)) !== true)
		return refuseProposal("DENIED");
	if (subject.state !== "ready") return refuseProposal("CONFLICT");
	const snapshot = structuredClone(await ports.snapshot(subject, ctx));
	if (!snapshot) return refuseProposal("NOT_FOUND");
	const { current, observed, pendingApprovals, promotions } = snapshot;
	if (observed.targetId !== subject.targetId)
		return refuseProposal("WRONG_TARGET");
	const { unit, numerator, denominator } = observed.exposure;
	if (
		!["requests", "assignments", "devices", "users"].includes(unit) ||
		!Number.isSafeInteger(numerator) ||
		numerator < 0 ||
		!Number.isSafeInteger(denominator) ||
		denominator < 1 ||
		numerator > denominator ||
		!Number.isSafeInteger(pendingApprovals) ||
		pendingApprovals < 0 ||
		promotions.length > 16 ||
		promotions.some((item) => !isText(item) || !parseDigest(item)) ||
		!Number.isSafeInteger(observed.observedAt) ||
		observed.observedAt > ctx.now() ||
		ctx.now() - observed.observedAt > 60000
	)
		return refuseProposal("INSUFFICIENT_EVIDENCE");
	const checked = inspectReleasePlan(current, ctx);
	if (!checked.ok) return refuseProposal("STALE_PLAN");
	const plan = checked.value;
	if (
		plan.tenant !== ctx.tenant ||
		plan.app !== subject.app ||
		plan.releaseId !== subject.subjectId
	)
		return refuseProposal("NOT_FOUND");
	if (
		plan.planDigest !== subject.planDigest ||
		plan.generation !== subject.generation ||
		plan.expiresAt !== subject.expiresAt
	)
		return refuseProposal("STALE_PLAN");
	const step = plan.assignments.find((a) => a.stepId === subject.stepId);
	if (!step || step.targetId !== subject.targetId)
		return refuseProposal("WRONG_TARGET");
	if (step.predecessorId !== observed.revision)
		return refuseProposal("STALE_PLAN");
	if (unit !== step.exposure.unit) return refuseProposal("INCOMPATIBLE");
	if (step.recovery === "unavailable")
		return refuseProposal("RECOVERY_UNAVAILABLE");
	const member = current.release.members.find((m) => m.key === step.memberKey);
	if (
		member?.subject.case !== "content" ||
		step.assurance !== "identical-bytes"
	)
		return refuseProposal("SOURCE_UNSUPPORTED");
	const sourceDigest = parseDigest(member.subject.value);
	if (!sourceDigest) return refuseProposal("INTEGRITY_MISMATCH");
	const proof = await ports.evidence(plan, step, ctx);
	if (proof.buildRequired !== false) return refuseProposal("BUILD_REQUIRED");
	if (proof.trusted !== true) return refuseProposal("UNTRUSTED_PUBLISHER");
	if (proof.compatible !== true) return refuseProposal("INCOMPATIBLE");
	if (ctx.signal?.aborted || (await ports.mayRead(subject, ctx)) !== true)
		return refuseProposal("REVOKED");
	const now = ctx.now();
	if (
		!Number.isSafeInteger(now) ||
		!Number.isSafeInteger(proof.expiresAt) ||
		proof.expiresAt <= now ||
		now >= plan.expiresAt ||
		now < observed.observedAt ||
		now - observed.observedAt > 60000
	)
		return refuseProposal("STALE_PLAN");
	const context = Object.freeze({
		sourceDigest,
		planDigest: plan.planDigest,
		generation: plan.generation,
		policyVersion: step.policyVersion,
		targetId: step.targetId,
		step: digestOf(step.stepId),
		inventoryVersion: digestOf(step.stateVersion),
		predecessor: digestOf(step.predecessorId),
		observedExposure: Object.freeze({ unit, numerator, denominator }),
		operation: step.operation,
		recovery: step.recovery,
		desiredExposure: Object.freeze({
			unit: step.exposure.unit,
			percent: step.exposure.percent,
		}),
		verification: Object.freeze([...step.evidenceDigests]),
		promotions: Object.freeze([...promotions]),
		pendingApprovals,
		expiresAt: plan.expiresAt,
	});
	const idempotencyKey = digestOf([
		ctx.tenant,
		ctx.principal,
		request.app,
		request.subjectId,
		request.expectedVersion,
		request.reason,
		context,
	]);
	return {
		ok: true,
		context,
		command: Object.freeze({ ...request, idempotencyKey }),
	} as const;
}
