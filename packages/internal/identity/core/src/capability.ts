export type ScopeEntry = Readonly<{
	port: string;
	resource: string;
	verbs: readonly string[];
}>;

export type Authority = Readonly<{
	subject: string;
	tenant: string;
	namespace: string;
	scope: readonly ScopeEntry[];
	expiresAt: string;
}>;

const capabilityKind: unique symbol = Symbol("hobo.capability-kind");

export type Capability<Kind extends string> = Readonly<{
	authority: Authority;
	readonly [capabilityKind]: Kind;
}>;

export type Principal = Capability<"svid">;

export type CapabilityDenial =
	| "subject-mismatch"
	| "tenant-mismatch"
	| "namespace-mismatch"
	| "scope-exceeds-principal"
	| "capability-expired"
	| "principal-expired"
	| "invalid-time";

export interface CapabilityMint<Kind extends string> {
	mint<Fields extends object>(
		authority: Authority,
		fields: Fields,
	): Capability<Kind> & Readonly<Fields>;
	owns(value: Capability<Kind>): boolean;
}

export function createCapabilityMint<Kind extends string>(
	kind: Kind,
): CapabilityMint<Kind> {
	const minted = new WeakSet<object>();
	return {
		mint<Fields extends object>(authority: Authority, fields: Fields) {
			const capability: Capability<Kind> & Readonly<Fields> = Object.freeze({
				...fields,
				authority: freezeAuthority(authority),
				[capabilityKind]: kind,
			});
			minted.add(capability);
			return capability;
		},
		owns(value: Capability<Kind>): boolean {
			return minted.has(value);
		},
	};
}

export function scopeCovers(
	outer: readonly ScopeEntry[],
	inner: readonly ScopeEntry[],
): boolean {
	return inner.every((wanted) =>
		wanted.verbs.every((verb) =>
			outer.some(
				(held) =>
					held.port === wanted.port &&
					held.resource === wanted.resource &&
					held.verbs.includes(verb),
			),
		),
	);
}

export function authorizeUse(
	capability: Capability<string>,
	principal: Principal,
	now: string,
): "authorized" | CapabilityDenial {
	const nowMs = Date.parse(now);
	if (!Number.isFinite(nowMs)) return "invalid-time";
	const held = capability.authority;
	const caller = principal.authority;
	if (held.subject !== caller.subject) return "subject-mismatch";
	if (held.tenant !== caller.tenant) return "tenant-mismatch";
	if (held.namespace !== caller.namespace) return "namespace-mismatch";
	if (!scopeCovers(caller.scope, held.scope)) return "scope-exceeds-principal";
	if (!(nowMs < Date.parse(caller.expiresAt))) return "principal-expired";
	if (!(nowMs < Date.parse(held.expiresAt))) return "capability-expired";
	return "authorized";
}

export function earlierExpiry(left: string, right: string): string {
	return Date.parse(left) <= Date.parse(right) ? left : right;
}

function freezeAuthority(authority: Authority): Authority {
	return Object.freeze({
		subject: authority.subject,
		tenant: authority.tenant,
		namespace: authority.namespace,
		expiresAt: authority.expiresAt,
		scope: Object.freeze(
			authority.scope.map((entry) =>
				Object.freeze({
					port: entry.port,
					resource: entry.resource,
					verbs: Object.freeze([...entry.verbs]),
				}),
			),
		),
	});
}
