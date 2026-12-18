import type {
	ActiveSvidRecord,
	Capability,
	ScopedTokenGrant,
} from "../../src/index.js";

const authority = {
	subject: "spiffe://yard/tenant-a/agent/deployer",
	tenant: "tenant-a",
	namespace: "hobo-broker",
	scope: [{ port: "database", resource: "shop.db", verbs: ["write"] }],
	expiresAt: "2099-01-01T00:00:00.000Z",
};

// @ts-expect-error
export const forgedSvid: ActiveSvidRecord = {
	authority,
	identityId: "svid-forged",
	subject: authority.subject,
	token: "forged",
	audience: authority.namespace,
	scope: authority.scope,
	expiresAt: authority.expiresAt,
	signerKid: "kid",
};

// @ts-expect-error
export const forgedCapability: Capability<"token-grant"> = { authority };

export function svidIsNotAGrant(svid: ActiveSvidRecord): ScopedTokenGrant {
	// @ts-expect-error
	return svid;
}
