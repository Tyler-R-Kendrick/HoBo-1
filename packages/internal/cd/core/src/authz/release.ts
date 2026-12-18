import type { PrincipalRef } from "@hobo/core";
import { createApprovalLedger } from "../adapters/approval.js";
import { parseDigest } from "../artifacts/digest.js";
import type {
	CdAction,
	CdAuthorizer,
	CdBase,
	CdContext,
	Digest,
} from "../ports.js";
import { appendOnce, digestOf, isJsonObject } from "../promotion/journal.js";
import {
	type ReleasePlanAuthority,
	type ReviewedPlan,
	recheckReleasePlan,
} from "../promotion/release-plan.js";
import { principalKey } from "./authorizer.js";

export const RELEASE_DECIDED = "release.AuthorizationDecided";
const governed = {
	inspect: "placement.scores",
	propose: "promote",
	approve: "approve",
	execute: "promote",
	pause: "fanout.halt",
	retry: "fanout.resume",
	recover: "rollback",
	administer: "camp.manage",
	"resolve-uncertain": "drift.remediate",
} as const satisfies Record<string, CdAction>;
export type ReleaseAction = keyof typeof governed;
export type ReleaseRole = "owner" | "operator" | "viewer" | "proposal-only";
type Privileged = Exclude<ReleaseAction, "inspect" | "propose" | "approve">;
type Resolution = Readonly<{
	status: "accepted" | "absent";
	evidenceDigest: Digest;
}>;
type Binding = Readonly<{
	plan: ReviewedPlan;
	targetId: Digest;
	stepId: string;
	operation: string;
	costMinor: number;
	resolution?: Resolution;
}>;
export type ReleaseDispatch = Binding & Readonly<{ action: Privileged }>;
export type ReleaseAuthorization =
	| ReleaseDispatch
	| (Binding &
			Readonly<{
				action: "inspect" | "propose" | "approve";
				purpose?: Privileged;
			}>);
type Assignment = ReviewedPlan["assignments"][number];

export type ReleaseAuthorityDeps = CdBase &
	Readonly<{
		authorizer: CdAuthorizer;
		role(
			principal: PrincipalRef,
			scope: Readonly<{
				tenant: string;
				app: string;
				targetId: Digest;
				stepId: string;
				operation: string;
				action: ReleaseAction;
			}>,
		): Promise<ReleaseRole | undefined>;
		refresh: ReleasePlanAuthority["refresh"];
		evidence(
			plan: ReviewedPlan,
			step: Assignment,
			ctx: CdContext,
		): Promise<
			Readonly<{
				trusted: boolean;
				compatible: boolean;
				buildRequired: boolean;
				expiresAt: number;
				resolution?: Resolution;
			}>
		>;
	}>;

type Reason =
	| "AUTHORIZED"
	| "REVOKED"
	| "WRONG_TARGET"
	| "SELF_APPROVAL"
	| "STALE_PLAN"
	| "APPROVAL_REQUIRED"
	| "INCOMPATIBLE"
	| "UNTRUSTED_PUBLISHER"
	| "BUILD_REQUIRED"
	| "INSUFFICIENT_EVIDENCE"
	| "AUDIT_UNAVAILABLE";
export type ReleaseDecision = Readonly<{
	allowed: boolean;
	reason: Reason;
	decisionId: Digest;
}>;

function may(role: ReleaseRole | undefined, action: ReleaseAction) {
	switch (role) {
		case "owner":
			return true;
		case "operator":
			return action !== "administer";
		case "viewer":
			return action === "inspect";
		case "proposal-only":
			return action === "inspect" || action === "propose";
		default:
			return false;
	}
}
function chain(actor: PrincipalRef) {
	const principals: PrincipalRef[] = [];
	for (let p: PrincipalRef | undefined = actor; p; p = p.delegatedBy) {
		if (
			!p.id?.trim() ||
			principals.length >= 16 ||
			principals.some((a) => principalKey(a) === principalKey(p))
		)
			return [];
		principals.push(p);
	}
	return principals;
}
function independent(left: PrincipalRef, right: PrincipalRef) {
	const a = chain(left),
		b = chain(right);
	return (
		a.length > 0 &&
		b.length > 0 &&
		a.every((x) => b.every((y) => principalKey(x) !== principalKey(y)))
	);
}
function privileged(action: ReleaseAction): action is Privileged {
	return (
		Object.hasOwn(governed, action) &&
		action !== "inspect" &&
		action !== "propose" &&
		action !== "approve"
	);
}

export function createReleaseAuthority(d: ReleaseAuthorityDeps) {
	const ledger = createApprovalLedger(d);
	async function recordedApproval(binding: Digest, by: string) {
		for await (const event of d.store.read(`cd-release-audit-${binding}`)) {
			if (
				event.tenant === d.tenant &&
				event.v === 1 &&
				event.type === RELEASE_DECIDED &&
				isJsonObject(event.data) &&
				event.data.binding === binding &&
				event.data.reason === "AUTHORIZED" &&
				event.data.action === "approve" &&
				digestOf(chain(event.actor)) === by
			)
				return true;
		}
		return false;
	}
	async function authorizedChain(
		actor: PrincipalRef,
		request: ReleaseAuthorization,
		action: ReleaseAction,
	) {
		const identities = chain(actor);
		if (!identities.length) return false;
		if (
			(action === "approve" || action === "resolve-uncertain") &&
			actor.kind !== "user"
		)
			return false;
		for (const p of identities) {
			if (p.kind === "agent" && action !== "propose" && action !== "inspect")
				return false;
			const role = await d.role(p, {
				tenant: d.tenant,
				app: request.plan.app,
				targetId: request.targetId,
				stepId: request.stepId,
				operation: request.operation,
				action,
			});
			if (!may(role, action)) return false;
		}
		return true;
	}
	async function check(
		request: ReleaseAuthorization,
		ctx: CdContext,
		binding: Digest,
		purpose: Privileged,
	): Promise<Reason> {
		const { plan, operation, targetId, stepId, action, costMinor, resolution } =
			request;
		if (
			!Object.hasOwn(governed, action) ||
			!privileged(purpose) ||
			ctx.signal?.aborted ||
			!(await authorizedChain(ctx.principal, request, action))
		)
			return "REVOKED";
		if (!Number.isSafeInteger(ctx.now()) || ctx.now() >= plan.expiresAt)
			return "STALE_PLAN";
		const live = recheckReleasePlan(plan, await d.refresh(plan, ctx), ctx);
		if (!live.ok) return "STALE_PLAN";
		const step = live.value.assignments.find((row) => row.stepId === stepId);
		if (!step || step.targetId !== targetId || operation !== step.operation)
			return "WRONG_TARGET";
		if (
			costMinor !== step.costMinor ||
			costMinor > plan.ceilingMinor ||
			live.value.projectedMinor > plan.ceilingMinor
		)
			return "STALE_PLAN";
		const subject = { promotionId: binding, scope: "release" };
		const facts = await ledger.facts(subject);
		const { requestedBy, decisionActor } = facts;
		if (
			facts.requestedExpiresAtMs !== undefined &&
			facts.requestedExpiresAtMs !== plan.expiresAt
		)
			return "STALE_PLAN";
		if (action === "approve") {
			if (!requestedBy || facts.decision !== undefined)
				return "APPROVAL_REQUIRED";
			if (!independent(ctx.principal, requestedBy)) return "SELF_APPROVAL";
		}
		if (privileged(action)) {
			if (
				!requestedBy ||
				!decisionActor ||
				facts.decision !== "approved" ||
				facts.decidedBy !== digestOf(chain(decisionActor))
			)
				return "APPROVAL_REQUIRED";
			if (
				!independent(requestedBy, decisionActor) ||
				!independent(ctx.principal, decisionActor)
			)
				return "SELF_APPROVAL";
			if (!(await recordedApproval(binding, facts.decidedBy)))
				return "APPROVAL_REQUIRED";
		}
		const audit = await d.authorizer.authorize(
			governed[action],
			{
				promotionId: binding,
				freightId: plan.releaseId,
				campId: step.target.campId,
				releaseAction: action,
				planDigest: plan.planDigest,
				targetId,
			},
			ctx,
		);
		if (
			!audit.ok ||
			(audit.value.proposalOnly && action !== "inspect" && action !== "propose")
		)
			return "REVOKED";
		if (action === "inspect") return "AUTHORIZED";
		const evidence = await d.evidence(live.value, step, ctx);
		if (
			privileged(action) &&
			decisionActor &&
			!(await authorizedChain(decisionActor, request, "approve"))
		)
			return "REVOKED";
		if (!(await authorizedChain(ctx.principal, request, action)))
			return "REVOKED";
		if (evidence.trusted !== true) return "UNTRUSTED_PUBLISHER";
		if (evidence.compatible !== true) return "INCOMPATIBLE";
		if (evidence.buildRequired !== false) return "BUILD_REQUIRED";
		if (
			!Number.isSafeInteger(evidence.expiresAt) ||
			ctx.now() >= evidence.expiresAt
		)
			return "INSUFFICIENT_EVIDENCE";
		if (purpose === "resolve-uncertain") {
			if (
				!resolution ||
				!parseDigest(resolution.evidenceDigest) ||
				!(resolution.status === "accepted" || resolution.status === "absent") ||
				resolution.status !== evidence.resolution?.status ||
				resolution.evidenceDigest !== evidence.resolution.evidenceDigest
			)
				return "INSUFFICIENT_EVIDENCE";
		} else if (resolution !== undefined) return "INCOMPATIBLE";
		if (ctx.now() >= plan.expiresAt || ctx.signal?.aborted) return "STALE_PLAN";
		if (action === "propose") {
			if (facts.decision !== undefined) return "STALE_PLAN";
			if (!(await ledger.request(subject, plan.expiresAt, ctx)))
				return "AUDIT_UNAVAILABLE";
		}
		if (action === "approve") {
			const saved = await ledger.decide(
				subject,
				true,
				digestOf(chain(ctx.principal)),
				ctx,
			);
			if (!saved.ok || saved.value !== "approved") return "APPROVAL_REQUIRED";
			const stored = await ledger.facts(subject);
			if (stored.decidedBy !== digestOf(chain(ctx.principal)))
				return "APPROVAL_REQUIRED";
		}
		return "AUTHORIZED";
	}
	async function authorize(
		request: ReleaseAuthorization,
		ctx: CdContext,
	): Promise<ReleaseDecision> {
		const { plan, action, targetId, stepId, operation, costMinor, resolution } =
			request;
		const scoped =
			!!d.tenant && ctx.tenant === d.tenant && plan.tenant === ctx.tenant;
		const actor: PrincipalRef =
			scoped && chain(ctx.principal).length
				? ctx.principal
				: { kind: "system", id: "cd-release-authority" };
		const purpose = privileged(action)
			? action
			: "purpose" in request
				? (request.purpose ?? "execute")
				: "execute";
		const binding = scoped
			? digestOf([
					d.tenant,
					plan.planDigest,
					plan.generation,
					plan.expiresAt,
					plan.ceilingMinor,
					plan.currency,
					targetId,
					stepId,
					operation,
					costMinor,
					purpose,
					resolution ?? null,
				])
			: digestOf([d.tenant, "wrong-target"]);
		let reason: Reason = "WRONG_TARGET";
		if (scoped) {
			try {
				reason = await check(request, ctx, binding, purpose);
			} catch {
				reason = "REVOKED";
			}
		}
		if (
			reason === "AUTHORIZED" &&
			(ctx.signal?.aborted || ctx.now() >= plan.expiresAt)
		)
			reason = "STALE_PLAN";
		const verb = Object.hasOwn(governed, action) ? action : "unknown";
		async function record(reason: Reason): Promise<ReleaseDecision> {
			const decisionId = digestOf([
				binding,
				verb,
				chain(actor),
				ctx.now(),
				reason,
			]);
			try {
				const saved = await appendOnce({
					store: d.store,
					streamId: `cd-release-audit-${binding}`,
					tenant: d.tenant,
					actor,
					type: RELEASE_DECIDED,
					idempotencyKey: decisionId,
					data: { decisionId, binding, action: verb, reason },
				});
				if (saved && saved.tenant === d.tenant) {
					if (
						reason === "AUTHORIZED" &&
						(ctx.signal?.aborted || ctx.now() >= plan.expiresAt)
					)
						return record("STALE_PLAN");
					return { allowed: reason === "AUTHORIZED", reason, decisionId };
				}
			} catch {
				return { allowed: false, reason: "AUDIT_UNAVAILABLE", decisionId };
			}
			return { allowed: false, reason: "AUDIT_UNAVAILABLE", decisionId };
		}
		return record(reason);
	}
	return {
		authorize,
		async dispatch(request: ReleaseDispatch, ctx: CdContext) {
			return (
				privileged(request.action) && (await authorize(request, ctx)).allowed
			);
		},
	};
}
