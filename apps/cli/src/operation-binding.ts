import type { IdentityService } from "@hobo/identity-core";
import {
	type AuthContext,
	capabilityForTool,
	resolveAuthContext,
	scopeAuthorizesCapability,
} from "@hobo/mcp";
import { createAccessCommand } from "./access-command.js";
import type { OperationsHost } from "./operations.js";
export type OperationResolver = (
	auth: AuthContext,
) => Promise<OperationsHost | undefined>;
export function operationBinding(resolve: OperationResolver) {
	return async (auth: AuthContext) => {
		const bound = await resolve(auth);
		if (!bound || !sameAccount(bound, auth)) return;
		return createAccessCommand({ operations: bound });
	};
}

function sameAccount(bound: OperationsHost, auth: AuthContext) {
	const { actor, tenant } = bound;
	const { subject, principal } = auth;
	if (
		tenant !== auth.tenant ||
		actor.kind !== principal.kind ||
		actor.delegatedBy !== undefined
	)
		return false;
	if (subject === actor.id) return principal.id === actor.id;
	return (
		actor.kind === "agent" &&
		subject === `spiffe://yard/${tenant}/agent/${actor.id}` &&
		(principal.id === subject || principal.id === actor.id)
	);
}

export function createAgentOperationSession(
	host: OperationsHost,
	identity: IdentityService,
	source: { readonly audience: string; token(): Promise<string | undefined> },
) {
	return {
		async resolve() {
			if (host.actor.kind !== "agent" || host.actor.delegatedBy) return;
			const token = await source.token();
			if (!token) return;
			const verified = await resolveAuthContext(identity, {
				token,
				audience: source.audience,
				now: host.now(),
			});
			if (!verified.ok) return;
			const { auth } = verified;
			if (
				!sameAccount(host, auth) ||
				!scopeAuthorizesCapability(auth.scope, capabilityForTool("access"))
			)
				return;
			return host;
		},
	};
}
