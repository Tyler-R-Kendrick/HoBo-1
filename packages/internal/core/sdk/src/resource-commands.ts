import { create, toJson } from "@bufbuild/protobuf";
import type { JsonValue } from "@hobo/core";
import { OperationApprovalSchema } from "./_generated/access_pb.js";
import {
	checkResourceAcceptance,
	checkResourceDecision,
	checkResourceExecution,
	checkResourceInvitation,
	checkResourceProposal,
	checkResourceQuery,
	checkResourceSharing,
	parseDeploymentObservation,
	parseOperationApproval,
	parseOperationCompletion,
	parseOperationReference,
} from "./_generated/cue/sdk/parse.js";
import type {
	DeploymentObservation,
	ObservedCondition,
	OperationAction,
	OperationApproval,
	OperationPlan,
	OperationRequest,
	Permission,
	Principal,
	ResourceAcceptance,
	ResourceDecision,
	ResourceExecution,
	ResourceInvitation,
	ResourceProposal,
	ResourceQuery,
	ResourceScope,
	ResourceSharing,
} from "./_generated/cue/sdk/types.js";
import { dispatchWindow, grantWindow } from "./grant-window.js";
import {
	type AccessContext,
	AccessDenied,
	accessBoundary,
	digest,
	resourceAccess,
} from "./resource-access.js";

export type DeploymentFact = Readonly<DeploymentObservation>;
export type DeploymentOperation = Readonly<OperationPlan>;
export type ResourceCommandHost = AccessContext &
	Readonly<{
		observe: () => Promise<DeploymentFact>;
		effects: Readonly<
			Partial<
				Record<
					OperationAction,
					{
						maximumCostMicros: (plan: DeploymentOperation) => Promise<number>;
						execute: (plan: DeploymentOperation) => Promise<void>;
						verify: (
							plan: DeploymentOperation,
							after: DeploymentFact,
						) => Promise<boolean>;
					}
				>
			>
		>;
	}>;

const remedies = {
	"health-failed": {
		action: "retry",
		next: "Retry the failed revision once and probe it before routing traffic.",
		rollback: "Restore the last healthy revision.",
	},
	"certificate-expired": {
		action: "renew-certificate",
		next: "Renew the certificate for the verified domain and check TLS.",
		rollback: "Switch back to the last verified certificate and route.",
	},
	"volume-full": {
		action: "expand-volume",
		next: "Provision a larger replacement volume and verify the copied data.",
		rollback: "Retain and remount the original volume before accepting writes.",
	},
	"credential-stale": {
		action: "refresh-binding",
		next: "Refresh the existing binding through the owner store and probe access.",
		rollback: "Restore the previous binding before retiring the old reference.",
	},
} as const;

function advice(condition: ObservedCondition) {
	switch (condition) {
		case "healthy":
			return { next: "No change required." };
		case "unknown":
			return {
				next: "Escalate with the resource and evidence reference. No automated remedy is available.",
			};
		default:
			return remedies[condition];
	}
}

const permissions = {
	retry: "deploy",
	promote: "deploy",
	restore: "restore",
	cleanup: "delete",
	"renew-certificate": "configure",
	"expand-volume": "configure",
	"refresh-binding": "configure",
} satisfies Record<OperationAction, Permission>;

function allowed(request: OperationRequest, fact: DeploymentFact) {
	switch (request.action) {
		case "retry":
		case "renew-certificate":
		case "expand-volume":
		case "refresh-binding": {
			const remedy = advice(fact.condition);
			return (
				"action" in remedy &&
				remedy.action === request.action &&
				request.target === fact.revision
			);
		}
		case "promote":
			return request.target !== fact.revision;
		case "restore":
			return request.target === fact.rollbackRef;
		case "cleanup":
			return request.target === fact.revision;
	}
}

function hashes(
	scopeId: string,
	executor: Principal,
	authorization: string,
	request: OperationRequest,
	before: DeploymentObservation,
) {
	const operationId = digest([
		scopeId,
		executor.kind,
		executor.id,
		authorization,
		request.action,
		request.target,
		request.budgetMicros,
		request.expiresAtMs,
		before.revision,
		before.condition,
		before.evidenceRef,
		before.observedAtMs,
		before.rollbackRef,
	]);
	return {
		operationId,
		approvalDigest: digest(["resource-approval-v1", operationId]),
	};
}

function view(approval: OperationApproval) {
	const { request, before } = approval.plan;
	const remedy = advice(before.condition);
	return {
		approval,
		operationId: approval.plan.operationId,
		approvalDigest: approval.approvalDigest,
		effect:
			"action" in remedy && remedy.action === request.action
				? remedy.next
				: `${request.action} ${request.target}`,
		rollback:
			request.action === "cleanup"
				? "Destructive. Recover only from a separately verified backup."
				: "action" in remedy && remedy.action === request.action
					? remedy.rollback
					: `Restore ${before.rollbackRef}`,
		ownerApprovalRequired: true,
	};
}

type AccessState = Awaited<
	ReturnType<ReturnType<typeof accessBoundary>["read"]>
>;

function progress(state: AccessState, id: string, ownerId: string) {
	const audit: { seq: number; actor: string; kind: string; event: string }[] =
		[];
	let approval: OperationApproval | undefined;
	let status:
		| "approved"
		| "started"
		| "cancelled"
		| "failed"
		| "recovered"
		| undefined;
	let evidenceRef: string | undefined;
	for (const event of state.events) {
		if (!event.type.startsWith("operation.")) continue;
		const entry = {
			seq: event.seq,
			actor: event.actor.id,
			kind: event.actor.kind,
			event: event.type,
		};
		if (event.actor.delegatedBy) throw new AccessDenied();
		if (event.type === "operation.Approved") {
			if (
				event.actor.kind !== "user" ||
				event.actor.id !== ownerId ||
				event.actor.delegatedBy
			)
				throw new AccessDenied();
			const item = parseOperationApproval(event.data);
			if (item.plan.operationId !== id) continue;
			if (status) throw new AccessDenied();
			audit.push(entry);
			approval = item;
			status = "approved";
			continue;
		}
		if (event.type === "operation.Checked") {
			const completion = parseOperationCompletion(event.data);
			if (completion.operationId !== id) continue;
			audit.push(entry);
			if (
				!approval ||
				event.actor.id !== approval.plan.executor.id ||
				event.actor.kind !== approval.plan.executor.kind
			)
				throw new AccessDenied();
			if (status !== "started") throw new AccessDenied();
			status = completion.verified ? "recovered" : "failed";
			evidenceRef = completion.evidenceRef;
			continue;
		}
		const ref = parseOperationReference(event.data);
		if (ref.operationId !== id) continue;
		audit.push(entry);
		if (!approval || status !== "approved") throw new AccessDenied();
		if (
			event.type === "operation.Cancelled"
				? event.actor.id !== ownerId || event.actor.kind !== "user"
				: event.actor.id !== approval.plan.executor.id ||
					event.actor.kind !== approval.plan.executor.kind
		)
			throw new AccessDenied();
		if (event.type === "operation.Started") status = "started";
		else if (event.type === "operation.Cancelled") status = "cancelled";
		else throw new AccessDenied();
	}
	return { status, approval, evidenceRef, audit };
}

export type ResourceCommand =
	| ResourceQuery
	| Required<ResourceProposal>
	| Required<ResourceDecision>
	| ResourceExecution
	| Required<ResourceInvitation>
	| Required<ResourceSharing>
	| ResourceAcceptance;
type Applied = ReturnType<typeof view> & {
	status: "proposed" | NonNullable<ReturnType<typeof progress>["status"]>;
	maximumCostMicros?: number;
	evidenceRef?: string | undefined;
	audit?: ReturnType<typeof progress>["audit"];
};
type Grants = ReturnType<typeof resourceAccess>;
export type ResourceOutcome =
	| Applied
	| { status: "audited"; grants: Awaited<ReturnType<Grants["audit"]>> }
	| { status: "observed"; scope: ResourceScope; fact: DeploymentFact }
	| {
			status: "diagnosed" | "escalate";
			scope: ResourceScope;
			fact: DeploymentFact;
			remedy: ReturnType<typeof advice>;
			ownerApprovalRequired: boolean;
	  }
	| ({ status: "previewed" } & Awaited<ReturnType<Grants["preview"]>>)
	| { status: "invited" | "revoked" | "accepted"; grantId: string }
	| { status: "denied" | "refused" | "unavailable"; reason: string };
class Refusal extends Error {}
function refuse(reason: string): never {
	throw new Refusal(reason);
}

export async function requireStarted(
	context: AccessContext,
	plan: DeploymentOperation,
) {
	const { scope, scopeId, actor, clock, read } = accessBoundary(context);
	const state = await read();
	const { status, approval } = progress(
		state,
		plan.operationId,
		context.ownerId,
	);
	const { authorization, executor, request, before } = plan;
	if (
		status !== "started" ||
		scope.tenant !== plan.scope.tenant ||
		scope.project !== plan.scope.project ||
		scope.environment !== plan.scope.environment ||
		scope.resource !== plan.scope.resource ||
		!approval ||
		actor.kind !== executor.kind ||
		actor.id !== executor.id ||
		state.authorize(permissions[request.action]).grantId !== authorization ||
		!grantWindow(before.observedAtMs, request.expiresAtMs, clock(), false) ||
		hashes(scopeId, executor, authorization, request, before).approvalDigest !==
			approval.approvalDigest
	)
		throw new AccessDenied();
}

export function resourceCommands(host: ResourceCommandHost) {
	const { scope, scopeId, actor, read, clock, requireOwner, owner } =
		accessBoundary(host);
	const access = resourceAccess(host);
	const { effects, observe } = host;
	const ownerId = host.ownerId;
	const current = async () => {
		const { revision, condition, evidenceRef, observedAtMs, rollbackRef } =
			await observe();
		return parseDeploymentObservation({
			revision,
			condition,
			evidenceRef,
			observedAtMs,
			rollbackRef,
		});
	};
	const quote = async (plan: DeploymentOperation) => {
		const driver = effects[plan.request.action];
		if (!driver) return refuse("unsupported");
		const cost = await driver.maximumCostMicros(structuredClone(plan));
		if (
			!Number.isSafeInteger(cost) ||
			cost < 0 ||
			cost > plan.request.budgetMicros
		)
			refuse("budget");
		return cost;
	};
	const fresh = (approval: OperationApproval, fact: DeploymentFact) => {
		const {
			request,
			before,
			executor,
			authorization,
			scope: requested,
			operationId,
		} = approval.plan;
		const now = clock();
		if (
			requested.tenant !== scope.tenant ||
			requested.project !== scope.project ||
			requested.environment !== scope.environment ||
			requested.resource !== scope.resource
		)
			throw new AccessDenied();
		if (!effects[request.action]) refuse("unsupported");
		if (
			!grantWindow(fact.observedAtMs, request.expiresAtMs, now, false) ||
			request.expiresAtMs - fact.observedAtMs > 300000
		)
			refuse("stale");
		const expected = hashes(scopeId, executor, authorization, request, fact);
		if (
			expected.operationId !== operationId ||
			expected.approvalDigest !== approval.approvalDigest ||
			hashes(scopeId, executor, authorization, request, before).operationId !==
				operationId ||
			!allowed(request, fact)
		)
			refuse("stale");
	};
	const verifyExecutor = (state: AccessState, plan: OperationPlan) => {
		const decision = state.authorize(
			permissions[plan.request.action],
			plan.executor,
		);
		if (decision.grantId !== plan.authorization) throw new AccessDenied();
	};
	const preview = async (request: OperationRequest): Promise<Applied> => {
		const state = await read();
		state.authorize("read");
		const before = await current();
		let executor: Principal = actor;
		let authorization = scopeId;
		try {
			authorization = state.authorize(permissions[request.action]).grantId;
		} catch (error) {
			if (!(error instanceof AccessDenied) || owner) throw error;
			executor = { kind: "user", id: ownerId };
		}
		const { operationId, approvalDigest } = hashes(
			scopeId,
			executor,
			authorization,
			request,
			before,
		);
		const approval = parseOperationApproval({
			approvalDigest,
			plan: { request, before, scope, executor, authorization, operationId },
		});
		fresh(approval, before);
		const maximumCostMicros = await quote(approval.plan);
		const currentAccess = await read();
		currentAccess.authorize("read");
		if (authorization !== scopeId) verifyExecutor(currentAccess, approval.plan);
		fresh(approval, before);
		return { status: "proposed", ...view(approval), maximumCostMicros };
	};
	const approve = async (approval: OperationApproval): Promise<Applied> => {
		requireOwner("approve");
		const state = await read();
		const { operationId, request } = approval.plan;
		state.authorize(permissions[request.action]);
		fresh(approval, approval.plan.before);
		verifyExecutor(state, approval.plan);
		await quote(approval.plan);
		fresh(approval, await current());
		verifyExecutor(state, approval.plan);
		const { status } = progress(state, operationId, ownerId);
		if (status) return { status, ...view(approval) };
		await state.append(
			"operation.Approved",
			toJson(
				OperationApprovalSchema,
				create(OperationApprovalSchema, approval),
				{ alwaysEmitImplicit: true },
			),
		);
		return { status: "approved", ...view(approval) };
	};
	const apply = async (
		operationId: string,
		intent: "cancel" | "execute" | "inspect",
	): Promise<Applied> => {
		const state = await read();
		state.authorize("read");
		const { status, approval, evidenceRef, audit } = progress(
			state,
			operationId,
			ownerId,
		);
		if (!approval || !status) throw new AccessDenied();
		const { plan } = approval;
		const { executor, request } = plan;
		if (!owner && (executor.id !== actor.id || executor.kind !== actor.kind))
			throw new AccessDenied();
		const result = {
			...view(approval),
			status,
			evidenceRef: evidenceRef ?? plan.before.evidenceRef,
		};
		if (intent === "inspect") return { ...result, audit };
		if (intent === "cancel") {
			requireOwner("cancel");
			if (status !== "approved") return result;
			await state.append("operation.Cancelled", { operationId });
			return { ...result, status: "cancelled" };
		}
		if (executor.id !== actor.id || executor.kind !== actor.kind)
			throw new AccessDenied();
		if (status !== "approved") return result;
		const effect = effects[request.action];
		if (!effect) return refuse("unsupported");
		await quote(plan);
		const fact = await current();
		fresh(approval, fact);
		verifyExecutor(state, plan);
		try {
			await state.append("operation.Started", { operationId });
		} catch (error) {
			const concurrent = await read();
			const previous = progress(concurrent, operationId, ownerId);
			concurrent.authorize(permissions[request.action]);
			if (!previous.status || previous.status === "approved") throw error;
			return { ...result, status: previous.status };
		}
		let dispatchedAtMs: number | undefined;
		let verified = false;
		let latest = plan.before.evidenceRef;
		try {
			const dispatch = structuredClone(plan);
			verifyExecutor(await read(), plan);
			const now = clock();
			if (!grantWindow(fact.observedAtMs, request.expiresAtMs, now, false))
				refuse("stale");
			await effect.execute(dispatch);
			dispatchedAtMs = now;
		} catch {
			dispatchedAtMs = undefined;
		}
		try {
			const after = await current();
			latest = after.evidenceRef;
			verified =
				dispatchedAtMs !== undefined &&
				dispatchWindow(dispatchedAtMs, after.observedAtMs, clock()) &&
				after.evidenceRef !== fact.evidenceRef &&
				after.condition === "healthy" &&
				(await effect.verify(structuredClone(plan), after)) === true;
		} catch {
			verified = false;
		}
		const checked = parseOperationCompletion({
			operationId,
			verified,
			evidenceRef: latest,
		});
		for (let attempt = 0; attempt < 3; attempt++) {
			const next = await read();
			const existing = progress(next, operationId, ownerId);
			if (existing.status === "failed" || existing.status === "recovered")
				return {
					...result,
					status: existing.status,
					evidenceRef: existing.evidenceRef,
				};
			if (existing.status !== "started") throw new AccessDenied();
			try {
				await next.append("operation.Checked", { ...checked });
				break;
			} catch (error) {
				if (attempt === 2) throw error;
			}
		}
		return {
			...result,
			status: checked.verified ? "recovered" : "failed",
			evidenceRef: checked.evidenceRef,
		};
	};
	const dispatch = async (
		input: JsonValue | ResourceCommand,
	): Promise<ResourceOutcome> => {
		const query = checkResourceQuery(input);
		if (query.ok) {
			if (query.value.intent === "audit")
				return { status: "audited", grants: await access.audit() };
			await access.authorize("read");
			const fact = await current();
			await access.authorize("read");
			if (query.value.intent === "status")
				return { status: "observed", scope, fact };
			const time = clock();
			if (fact.observedAtMs > time || time - fact.observedAtMs >= 300000)
				refuse("stale");
			const remedy = advice(fact.condition);
			return {
				status: fact.condition === "unknown" ? "escalate" : "diagnosed",
				scope,
				fact,
				remedy,
				ownerApprovalRequired: "action" in remedy,
			};
		}
		const proposal = checkResourceProposal(input);
		if (proposal.ok && proposal.value.intent === "propose")
			return preview(proposal.value.request);
		const decision = checkResourceDecision(input);
		if (decision.ok && decision.value.intent === "approve")
			return approve(decision.value.approval);
		const execution = checkResourceExecution(input);
		if (execution.ok)
			return apply(execution.value.operationId, execution.value.intent);
		const invite = checkResourceInvitation(input);
		if (invite.ok && invite.value.intent === "preview")
			return {
				status: "previewed",
				...(await access.preview(invite.value.invitation)),
			};
		const sharing = checkResourceSharing(input);
		if (sharing.ok && sharing.value.intent === "invite")
			return {
				status: "invited",
				...(await access.invite(
					sharing.value.invitation,
					sharing.value.grantId,
				)),
			};
		const response = checkResourceAcceptance(input);
		if (response.ok) {
			if (response.value.intent === "revoke")
				await access.revoke(response.value.grantId);
			else await access.accept(response.value.grantId);
			return {
				status: response.value.intent === "revoke" ? "revoked" : "accepted",
				grantId: response.value.grantId,
			};
		}
		return refuse("invalid");
	};
	return async (
		input: JsonValue | ResourceCommand,
	): Promise<ResourceOutcome> => {
		try {
			return await dispatch(input);
		} catch (error) {
			if (error instanceof AccessDenied)
				return { status: "denied", reason: "resource_access" };
			if (error instanceof Refusal)
				return { status: "refused", reason: error.message };
			return { status: "unavailable", reason: "refresh_before_retry" };
		}
	};
}
