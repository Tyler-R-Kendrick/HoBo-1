import { createHash } from "node:crypto";
import { create, toJson } from "@bufbuild/protobuf";
import { evaluatePolicyPack, type PolicyPack } from "@hobo/contracts";
import type { EventEnvelope, JsonValue } from "@hobo/core";
import {
	ResourceGrantSchema,
	type ResourceScope as ResourceRecord,
} from "./_generated/access_pb.js";
import {
	type ParsedResourceGrant,
	parseGrantReference,
	parseIdentifier,
	parseInvitation,
	parsePermission,
	parsePrincipal,
	parseResourceGrant,
	parseResourceScope,
} from "./_generated/cue/sdk/parse.js";
import type {
	Invitation,
	Permission,
	Principal,
	ResourceGrant,
} from "./_generated/cue/sdk/types.js";
import { grantWindow } from "./grant-window.js";
import type { OperatorExecutionContext } from "./waiver-chaos-execution.js";

export type AccessScope = Readonly<
	Omit<ResourceRecord, "$typeName" | "$unknown">
>;
export type AccessInvitation = Readonly<Invitation>;
export type AccessPermission = Permission;
export type AccessContext = OperatorExecutionContext &
	Readonly<{
		scope: AccessScope;
		ownerId: string;
		policyPack: PolicyPack;
	}>;

export class AccessDenied extends Error {
	constructor() {
		super("Resource access denied");
	}
}

export function digest(value: JsonValue) {
	return createHash("sha256").update(JSON.stringify(value)).digest("hex");
}

function permitted(role: Invitation["role"], action: Permission) {
	switch (role) {
		case "viewer":
			return action === "read";
		case "operator":
			return (
				action === "read" ||
				action === "deploy" ||
				action === "configure" ||
				action === "restore"
			);
		case "automation":
			return action === "read" || action === "deploy";
	}
}

function subject(actor: Principal) {
	return JSON.stringify([actor.kind, actor.id]);
}

function validActions({
	role,
	recipient,
	actions,
}: Invitation | ParsedResourceGrant) {
	return (
		(role === "automation"
			? recipient.kind !== "user"
			: recipient.kind === "user") &&
		new Set(actions).size === actions.length &&
		actions.every((action) => permitted(role, action))
	);
}

export function accessBoundary(options: AccessContext) {
	const scope = parseResourceScope(options.scope);
	const ownerId = parseIdentifier(options.ownerId);
	if (
		scope.tenant !== options.tenant ||
		options.actor.delegatedBy !== undefined ||
		options.actor.kind === "system"
	)
		throw new AccessDenied();
	const actor = parsePrincipal(options.actor);
	const owner = actor.kind === "user" && actor.id === ownerId;
	const scopeId = digest([
		scope.tenant,
		scope.project,
		scope.environment,
		scope.resource,
		ownerId,
	]);
	const stream = `resource-access:${scopeId}`;
	const { store, policyPack, now } = options;
	const scopes = options.actorScopes ? new Set(options.actorScopes) : undefined;
	const clock = () => {
		const time = Date.parse(now());
		if (!Number.isSafeInteger(time) || time < 0) throw new AccessDenied();
		return time;
	};
	const policy = (who: Principal, role: string, action: string) => {
		if (
			scopes &&
			subject(who) === subject(actor) &&
			!scopes.has(`resource.${action}`)
		)
			return false;
		let failed = false;
		const { decision } = evaluatePolicyPack({
			pack: {
				...policyPack,
				rules: policyPack.rules.map((rule) => ({
					...rule,
					when: (request) => {
						try {
							return rule.when(request);
						} catch {
							failed = true;
							return false;
						}
					},
				})),
			},
			request: {
				subject: { kind: who.kind, id: who.id, roles: [role] },
				action: `resource.${action}`,
				resource: { kind: "deployment", id: scope.resource },
				phase: action === "read" ? "observe" : "apply",
				context: { ...scope },
			},
		});
		return (
			!failed &&
			decision.effect === "allow" &&
			decision.obligations.length === 0 &&
			decision.violations.length === 0
		);
	};
	const requireOwner = (action: string) => {
		if (!owner || !policy(actor, "owner", action)) throw new AccessDenied();
	};
	async function read() {
		const grants = new Map<string, ParsedResourceGrant>();
		const accepted = new Set<string>();
		const revoked = new Set<string>();
		const events: EventEnvelope[] = [];
		let seq = 0;
		for await (const event of store.read(stream)) {
			if (
				event.streamId !== stream ||
				event.tenant !== scope.tenant ||
				event.project !== scope.project ||
				event.seq !== seq + 1
			)
				throw new AccessDenied();
			seq = event.seq;
			events.push(event);
			const byOwner =
				event.actor.kind === "user" &&
				event.actor.id === ownerId &&
				!event.actor.delegatedBy;
			switch (event.type) {
				case "resource.Invited": {
					const grant = parseResourceGrant(event.data);
					if (!byOwner || grants.has(grant.grantId) || !validActions(grant))
						throw new AccessDenied();
					grants.set(grant.grantId, grant);
					break;
				}
				case "resource.Accepted": {
					const { grantId } = parseGrantReference(event.data);
					const grant = grants.get(grantId);
					if (
						!grant ||
						event.actor.delegatedBy ||
						grant.recipient.kind !== event.actor.kind ||
						grant.recipient.id !== event.actor.id ||
						revoked.has(grantId)
					)
						throw new AccessDenied();
					accepted.add(grantId);
					break;
				}
				case "resource.Revoked": {
					const { grantId } = parseGrantReference(event.data);
					if (!byOwner || !grants.has(grantId)) throw new AccessDenied();
					revoked.add(grantId);
					break;
				}
				default:
					if (!event.type.startsWith("operation.")) throw new AccessDenied();
			}
		}
		const live = (grant: ResourceGrant, time: number) =>
			grantWindow(
				grant.issuedAtMs,
				grant.expiresAtMs,
				time,
				revoked.has(grant.grantId),
			);
		function authorize(request: Permission, who: Principal = actor) {
			const action = parsePermission(request);
			if (
				who.kind === "user" &&
				who.id === ownerId &&
				policy(who, "owner", action)
			)
				return { role: "owner", grantId: scopeId };
			const time = clock();
			for (const grant of grants.values()) {
				if (
					accepted.has(grant.grantId) &&
					live(grant, time) &&
					subject(grant.recipient) === subject(who) &&
					grant.actions.includes(action) &&
					policy(who, grant.role, action)
				)
					return { role: grant.role, grantId: grant.grantId };
			}
			throw new AccessDenied();
		}
		async function append(type: string, data: JsonValue) {
			await store.append(stream, [{ type, data }], {
				actor,
				tenant: scope.tenant,
				project: scope.project,
				expectedSeq: seq,
			});
		}
		return { seq, grants, accepted, revoked, live, events, authorize, append };
	}
	return { clock, actor, scope, scopeId, owner, requireOwner, policy, read };
}

export function resourceAccess(options: AccessContext) {
	const { clock, actor, scope, scopeId, requireOwner, policy, read } =
		accessBoundary(options);
	const confirm = (source: AccessInvitation, seq: number) => {
		requireOwner("invite");
		const invite = parseInvitation(source);
		const { recipient, role, actions, purpose, expiresAtMs } = invite;
		if (
			!validActions(invite) ||
			!purpose.trim() ||
			subject(actor) === subject(recipient) ||
			expiresAtMs <= clock() ||
			!actions.every(
				(action) =>
					policy(actor, "owner", action) && policy(recipient, role, action),
			)
		)
			throw new AccessDenied();
		const grantId = digest([
			scopeId,
			seq,
			subject(recipient),
			role,
			actions,
			purpose,
			expiresAtMs,
		]);
		const summary =
			recipient.id +
			" (" +
			role +
			") can " +
			actions.join(", ") +
			" on " +
			[scope.tenant, scope.project, scope.environment, scope.resource].join(
				"/",
			) +
			" until " +
			new Date(expiresAtMs).toISOString() +
			" for " +
			purpose;
		return { scope, grantId, summary, invite };
	};
	return {
		async preview(invitation: AccessInvitation) {
			requireOwner("invite");
			return confirm(invitation, (await read()).seq);
		},
		async invite(invitation: AccessInvitation, previewDigest: string) {
			requireOwner("invite");
			const state = await read();
			const { grantId, invite } = confirm(invitation, state.seq);
			if (grantId !== previewDigest) throw new AccessDenied();
			const { recipient, role, actions, expiresAtMs } = invite;
			const grant = create(ResourceGrantSchema, {
				grantId,
				recipient,
				role,
				actions,
				expiresAtMs,
				issuedAtMs: clock(),
			});
			if (grant.issuedAtMs >= expiresAtMs) throw new AccessDenied();
			await state.append(
				"resource.Invited",
				toJson(ResourceGrantSchema, grant, { alwaysEmitImplicit: true }),
			);
			return { grantId };
		},
		async accept(id: string) {
			const { grantId } = parseGrantReference({ grantId: id });
			const state = await read();
			const grant = state.grants.get(grantId);
			if (
				!grant ||
				subject(grant.recipient) !== subject(actor) ||
				!state.live(grant, clock()) ||
				!grant.actions.every((action) => policy(actor, grant.role, action))
			)
				throw new AccessDenied();
			if (!state.accepted.has(grantId))
				await state.append("resource.Accepted", { grantId });
		},
		async revoke(id: string) {
			requireOwner("revoke");
			const { grantId } = parseGrantReference({ grantId: id });
			const state = await read();
			if (!state.grants.has(grantId)) throw new AccessDenied();
			if (!state.revoked.has(grantId))
				await state.append("resource.Revoked", { grantId });
		},
		async audit() {
			requireOwner("read");
			const { grants, accepted, revoked, live } = await read();
			const time = clock();
			return [...grants.values()].map((grant: ResourceGrant) => ({
				...grant,
				status: revoked.has(grant.grantId)
					? "revoked"
					: !live(grant, time)
						? "expired"
						: accepted.has(grant.grantId)
							? "accepted"
							: "invited",
			}));
		},
		async authorize(action: Permission) {
			return (await read()).authorize(action);
		},
	};
}
