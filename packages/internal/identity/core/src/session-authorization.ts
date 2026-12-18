import type { PrincipalRef } from "./attestation.js";
import type { ScopeEntry } from "./identity-service.js";

export type SessionBinding = Readonly<{
	issuer: string;
	audience: string;
	relay: string;
	tenant: string;
	project: string;
	owner: string;
	actor: PrincipalRef;
	version: number;
}>;

export type SessionRequest = SessionBinding &
	Readonly<{
		handle: string;
		port: string;
		resource: string;
		verb: string;
	}>;

export type SessionGrant = SessionBinding &
	Readonly<{
		expiresAtMs: number;
		revoked: boolean;
		scope: readonly ScopeEntry[];
		delegation?: Readonly<{
			expiresAtMs: number;
			revoked: boolean;
			scope: readonly ScopeEntry[];
		}>;
	}>;

export interface SessionAuthority {
	verify(handle: string): Promise<SessionGrant | null>;
}

function permits(
	scope: readonly ScopeEntry[],
	request: SessionRequest,
): boolean {
	return scope.some(
		(entry) =>
			entry.port === request.port &&
			entry.resource === request.resource &&
			Array.isArray(entry.verbs) &&
			entry.verbs.includes(request.verb),
	);
}

export async function authorizeSession(
	request: SessionRequest,
	authority: SessionAuthority,
	now: () => number = Date.now,
): Promise<"authorized" | "denied" | "unavailable"> {
	try {
		const grant = await authority.verify(request.handle);
		const time = now();
		if (
			grant?.revoked !== false ||
			!Number.isSafeInteger(time) ||
			!Number.isSafeInteger(grant.expiresAtMs) ||
			grant.expiresAtMs <= time ||
			!Number.isSafeInteger(grant.version) ||
			grant.version < 1 ||
			grant.version !== request.version
		)
			return "denied";
		for (const key of [
			"issuer",
			"audience",
			"tenant",
			"project",
			"relay",
			"owner",
		] as const) {
			if (!grant[key] || grant[key] !== request[key]) return "denied";
		}
		const origin = URL.parse(grant.relay);
		if (
			origin?.protocol !== "https:" ||
			origin.origin !== grant.relay ||
			!request.handle ||
			!request.port ||
			!request.verb ||
			!request.resource ||
			!grant.actor.id ||
			grant.actor.kind !== request.actor.kind ||
			grant.actor.id !== request.actor.id ||
			!permits(grant.scope, request)
		)
			return "denied";
		switch (grant.actor.kind) {
			case "user":
				return grant.actor.id === grant.owner ? "authorized" : "denied";
			case "service":
			case "workload":
				return request.port === "inference" ? "denied" : "authorized";
			case "agent": {
				const delegated = grant.delegation;
				return delegated?.revoked === false &&
					Number.isSafeInteger(delegated.expiresAtMs) &&
					delegated.expiresAtMs > time &&
					permits(delegated.scope, request)
					? "authorized"
					: "denied";
			}
			default:
				return "denied";
		}
	} catch {
		return "unavailable";
	}
}
