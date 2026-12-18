import { describe, expect, it } from "vitest";
import {
	type ActiveSvidRecord,
	createFixtureHostAttestor,
	createInMemoryProviderStsExchange,
	createInMemoryVault,
	IdentityService,
	mintOidcFederationAssertion,
	type ScopedTokenGrant,
	TokenBroker,
} from "../src/index.js";
import type { JsonObject } from "../src/json.js";
import {
	fixtureIdentityService,
	issueFixtureSvid,
} from "./support/issued-svid.js";

const ISSUER_URL = "https://identity.yard.example";
const NOW = "2026-06-25T15:00:00.000Z";
const IMAGE_DIGEST =
	"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const CODE_DIGEST =
	"sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

// A fixture-only root credential. It is never shipped and only ever lives inside
// the in-memory vault; the secret-scan test below proves it never leaks out.
const FIXTURE_ROOT_SECRET = "fixture-root-credential-3f9a-DO-NOT-SHIP";

function launchMeasurement(overrides: JsonObject = {}) {
	return {
		runId: "run-20260625-identity-628",
		tenant: "tenant-a",
		parentPrincipal: { kind: "user", id: "user:platform-admin" },
		codeVersion: { digest: CODE_DIGEST, version: "git:628-identity" },
		componentImageDigest: IMAGE_DIGEST,
		hostId: "host-firecracker-1",
		issuedAt: "2026-06-25T14:59:30.000Z",
		expiresAt: "2026-06-25T15:01:00.000Z",
		nonce: "nonce-hobo-628",
		isolationTier: "firecracker-microvm",
		...overrides,
	};
}

async function issuedSvid(): Promise<{
	service: IdentityService;
	svid: ActiveSvidRecord;
}> {
	const service = new IdentityService({
		issuerUrl: ISSUER_URL,
		genesisKeyId: "yard-genesis-2026-07",
	});
	const attestor = createFixtureHostAttestor({ hostId: "host-firecracker-1" });
	const document = await attestor.createDocument({
		launchMeasurement: launchMeasurement(),
	});
	const result = await service.issueSvidFromAttestation({
		attestationDocument: document,
		requestedScope: {
			port: "database",
			resource: "shop.db",
			verbs: ["write", "read"],
		},
		audience: "hobo-broker",
		agentName: "deployer",
		hostPublicKeys: attestor.publicKeys(),
		knownImageDigests: [IMAGE_DIGEST],
		now: NOW,
	});
	if (result.status !== "issued")
		throw new Error(`expected issued, got ${result.status}`);
	return { service, svid: result.svid };
}

describe("identity + token events carry never-compact credential-audit retention", () => {
	it("identity.Issued retention is never-compacted", async () => {
		const { service } = await issuedSvid();
		const events = service.getAuditEvents();
		expect(events).toHaveLength(1);
		expect(events[0]?.type).toBe("identity.Issued");
		expect(events[0]?.retention.neverCompact).toBe(true);
		expect(events[0]?.retention.class).toBe("security-audit");
	});

	it("token.Granted retention is never-compacted and shares the identity retention object", async () => {
		const { svid, service } = await issuedSvid();
		const broker = new TokenBroker({
			identity: service,
			vault: createInMemoryVault({
				reference: "tokenref://vault/root-1",
				rootSecret: FIXTURE_ROOT_SECRET,
			}),
			audience: "provider-sts",
		});
		const granted = broker.grantForDeploy({
			svid,
			scope: { port: "database", resource: "shop.db", action: "write" },
			deployId: "deploy-42",
			now: NOW,
		});
		expect(granted.status).toBe("granted");
		const tokenEvent = broker.getAuditEvents()[0];
		const identityEvent = service.getAuditEvents()[0];
		expect(tokenEvent?.type).toBe("token.Granted");
		expect(tokenEvent?.retention.neverCompact).toBe(true);
		// same frozen retention descriptor as the identity events
		expect(tokenEvent?.retention).toBe(identityEvent?.retention);
	});
});

describe("token broker mints a per-deploy scoped token bound to the SVID", () => {
	it("mints a token bound to the SVID subject and scope, emitting token.Granted", async () => {
		const { svid, service } = await issuedSvid();
		const broker = new TokenBroker({
			identity: service,
			vault: createInMemoryVault({
				reference: "tokenref://vault/root-1",
				rootSecret: FIXTURE_ROOT_SECRET,
			}),
			audience: "provider-sts",
			ttlSeconds: 600,
		});
		const granted = broker.grantForDeploy({
			svid,
			scope: { port: "database", resource: "shop.db", action: "write" },
			deployId: "deploy-42",
			now: NOW,
		});
		expect(granted.status).toBe("granted");
		if (granted.status !== "granted") return;

		expect(granted.grant.svidSubject).toBe(svid.subject);
		expect(granted.grant.svidIdentityId).toBe(svid.identityId);
		expect(granted.grant.token.startsWith("hobotok_")).toBe(true);
		expect(granted.grant.expiresAt).toBe(
			new Date(Date.parse(NOW) + 600 * 1000).toISOString(),
		);
		expect(granted.events[0]?.type).toBe("token.Granted");
		expect(granted.events[0]?.data.svidSubject).toBe(svid.subject);
		expect(granted.events[0]?.data.tokenRef).toMatch(
			/^tokenref:\/\/broker\/grant\//,
		);

		// deterministic: the same binding mints the same fixture token
		const broker2 = new TokenBroker({
			identity: service,
			vault: createInMemoryVault({
				reference: "tokenref://vault/root-1",
				rootSecret: FIXTURE_ROOT_SECRET,
			}),
			audience: "provider-sts",
			ttlSeconds: 600,
		});
		const again = broker2.grantForDeploy({
			svid,
			scope: { port: "database", resource: "shop.db", action: "write" },
			deployId: "deploy-42",
			now: NOW,
		});
		expect(again.status === "granted" && again.grant.token).toBe(
			granted.grant.token,
		);
	});

	it("rejects a broker scope the SVID does not authorize (no widening past the SVID)", async () => {
		const { svid, service } = await issuedSvid();
		const broker = new TokenBroker({
			identity: service,
			vault: createInMemoryVault({
				reference: "tokenref://vault/root-1",
				rootSecret: FIXTURE_ROOT_SECRET,
			}),
			audience: "provider-sts",
		});
		const denied = broker.grantForDeploy({
			svid,
			scope: { port: "database", resource: "shop.db", action: "delete" },
			deployId: "deploy-42",
			now: NOW,
		});
		expect(denied.status).toBe("denied");
		if (denied.status !== "denied") return;
		expect(denied.reason).toBe("scope-not-authorized-by-svid");
		expect(broker.getAuditEvents()).toHaveLength(0);
	});

	it("emits token.Used and token.Revoked over the grant lifecycle", async () => {
		const { svid, service } = await issuedSvid();
		const broker = new TokenBroker({
			identity: service,
			vault: createInMemoryVault({
				reference: "tokenref://vault/root-1",
				rootSecret: FIXTURE_ROOT_SECRET,
			}),
			audience: "provider-sts",
		});
		const granted = broker.grantForDeploy({
			svid,
			scope: { port: "database", resource: "shop.db", action: "read" },
			deployId: "deploy-7",
			now: NOW,
		});
		if (granted.status !== "granted") throw new Error("expected granted");

		const used = broker.useToken({
			grant: granted.grant,
			principal: svid,
			now: NOW,
		});
		expect(used.status).toBe("used");
		expect(used.events[0]?.type).toBe("token.Used");

		const revoked = broker.revokeToken({
			grantId: granted.grant.grantId,
			reason: "deploy-complete",
			now: NOW,
		});
		expect(revoked.status).toBe("revoked");
		expect(revoked.events[0]?.type).toBe("token.Revoked");

		const afterRevoke = broker.useToken({
			grant: granted.grant,
			principal: svid,
			now: NOW,
		});
		expect(afterRevoke.status).toBe("denied");
		if (afterRevoke.status === "denied")
			expect(afterRevoke.reason).toBe("grant-revoked");

		const regrant = broker.grantForDeploy({
			svid,
			scope: { port: "database", resource: "shop.db", action: "read" },
			deployId: "deploy-7",
			now: NOW,
		});
		expect(regrant).toMatchObject({
			status: "denied",
			reason: "grant-revoked",
		});
	});

	it("keeps the authorized scope and refuses an unparseable clock", async () => {
		const { svid, service } = await issuedSvid();
		const broker = new TokenBroker({
			identity: service,
			vault: createInMemoryVault({
				reference: "tokenref://vault/root-1",
				rootSecret: FIXTURE_ROOT_SECRET,
			}),
			audience: "provider-sts",
			ttlSeconds: 60,
		});
		const scope = { port: "database", resource: "shop.db", action: "read" };
		const granted = broker.grantForDeploy({
			svid,
			scope,
			deployId: "deploy-8",
			now: NOW,
		});
		if (granted.status !== "granted") throw new Error("expected granted");
		scope.resource = "billing.db";
		scope.action = "delete";
		expect(broker.getGrant(granted.grant.grantId)?.scope).toEqual({
			port: "database",
			resource: "shop.db",
			action: "read",
		});
		expect(
			broker.useToken({
				grant: granted.grant,
				principal: svid,
				now: "garbage",
			}),
		).toMatchObject({ status: "denied", reason: "invalid-time" });
		expect(
			broker.grantForDeploy({
				svid,
				scope: { port: "database", resource: "shop.db", action: "read" },
				deployId: "deploy-9",
				now: "garbage",
			}),
		).toMatchObject({ status: "denied", reason: "invalid-time" });
	});
});

describe("secret-scan: no static vaulted secret leaks outside the vault", () => {
	it("the minted token, grant record, and every emitted event exclude the root secret", async () => {
		const { svid, service } = await issuedSvid();
		const broker = new TokenBroker({
			identity: service,
			vault: createInMemoryVault({
				reference: "tokenref://vault/root-1",
				rootSecret: FIXTURE_ROOT_SECRET,
			}),
			audience: "provider-sts",
		});
		const granted = broker.grantForDeploy({
			svid,
			scope: { port: "database", resource: "shop.db", action: "write" },
			deployId: "deploy-42",
			now: NOW,
		});
		if (granted.status !== "granted") throw new Error("expected granted");
		broker.useToken({ grant: granted.grant, principal: svid, now: NOW });
		broker.revokeToken({
			grantId: granted.grant.grantId,
			reason: "done",
			now: NOW,
		});

		const surface = JSON.stringify({
			grant: granted.grant,
			events: broker.getAuditEvents(),
		});
		// The raw root credential must never cross the vault boundary.
		expect(surface.includes(FIXTURE_ROOT_SECRET)).toBe(false);
		// What crosses is a non-secret reference and one-way-derived material.
		expect(granted.grant.vaultReference).toBe("tokenref://vault/root-1");
		expect(granted.grant.token).not.toContain(FIXTURE_ROOT_SECRET);
	});
});

describe("S3-03: keyless provider-STS token exchange (oidc-federation)", () => {
	function stsBroker(
		service: IdentityService,
		options: { available?: boolean; ttlSeconds?: number } = {},
	) {
		return new TokenBroker({
			identity: service,
			vault: createInMemoryVault({
				reference: "tokenref://vault/root-1",
				rootSecret: FIXTURE_ROOT_SECRET,
			}),
			audience: "object-host",
			sts: createInMemoryProviderStsExchange({
				provider: "object-host",
				audience: "object-host",
				ttlSeconds: options.ttlSeconds ?? 600,
				available: options.available ?? true,
			}),
		});
	}

	it("mints a scoped provider token via the OIDC-federation exchange, no static secret", async () => {
		const { svid, service } = await issuedSvid();
		const broker = stsBroker(service);
		const granted = broker.grantForDeploy({
			svid,
			scope: { port: "database", resource: "shop.db", action: "write" },
			deployId: "deploy-42",
			now: NOW,
		});
		expect(granted.status).toBe("granted");
		if (granted.status !== "granted") return;

		// Keyless: the credential came from the exchange, not the vaulted static key.
		expect(granted.grant.credentialSource).toBe("oidc-federation");
		expect(granted.grant.token.startsWith("providertok_")).toBe(true);
		expect(granted.grant.token.startsWith("hobotok_")).toBe(false);
		expect(granted.grant.providerTokenRef).toBe(
			"tokenref://provider/object-host/shop.db/write/0",
		);
		expect(broker.brokeredCounts).toEqual({ federated: 1, fallback: 0 });

		// The vaulted root secret never crosses the boundary on the federated path.
		const surface = JSON.stringify({
			grant: granted.grant,
			events: broker.getAuditEvents(),
		});
		expect(surface.includes(FIXTURE_ROOT_SECRET)).toBe(false);
	});

	it("keeps the brokered ratio ≥99% across a batch (NFR-005)", async () => {
		const { svid, service } = await issuedSvid();
		const broker = stsBroker(service);
		for (let i = 0; i < 100; i += 1) {
			const granted = broker.grantForDeploy({
				svid,
				scope: { port: "database", resource: "shop.db", action: "read" },
				deployId: `deploy-batch-${i}`,
				now: NOW,
			});
			expect(granted.status).toBe("granted");
		}
		expect(broker.brokeredCounts.federated).toBe(100);
		expect(broker.brokeredRatio()).toBeGreaterThanOrEqual(0.99);
	});

	it("rejects an expired exchanged token (past-TTL grant cannot be used)", async () => {
		const { svid, service } = await issuedSvid();
		const broker = stsBroker(service, { ttlSeconds: 600 });
		const granted = broker.grantForDeploy({
			svid,
			scope: { port: "database", resource: "shop.db", action: "read" },
			deployId: "deploy-exp",
			now: NOW,
		});
		if (granted.status !== "granted") throw new Error("expected granted");
		expect(granted.grant.credentialSource).toBe("oidc-federation");

		const afterExpiry = new Date(Date.parse(NOW) + 601 * 1000).toISOString();
		const used = broker.useToken({
			grant: granted.grant,
			principal: svid,
			now: afterExpiry,
		});
		expect(used.status).toBe("denied");
		if (used.status === "denied") expect(used.reason).toBe("grant-expired");
	});

	it("the STS itself rejects a stale OIDC assertion (no token minted from expired input)", () => {
		const sts = createInMemoryProviderStsExchange({
			provider: "object-host",
			audience: "object-host",
			ttlSeconds: 600,
		});
		const scope = {
			port: "database",
			resource: "shop.db",
			action: "read",
		} as const;
		const subject = "spiffe://yard/tenant-a/agent/deployer";
		const assertion = mintOidcFederationAssertion({
			issuer: "https://identity.yard.example",
			subject,
			audience: "object-host",
			scope,
			now: NOW,
			ttlSeconds: 120,
		});
		const stale = new Date(Date.parse(NOW) + 121 * 1000).toISOString();
		const result = sts.exchange({
			oidcToken: assertion.token,
			audience: "object-host",
			subject,
			scope,
			now: stale,
		});
		expect(result.status).toBe("rejected");
		if (result.status === "rejected")
			expect(result.reason).toBe("oidc-assertion-expired");

		const [tag, , signature] = assertion.token.split(".");
		const neverExpires = Buffer.from(
			JSON.stringify({
				iss: "https://identity.yard.example",
				sub: subject,
				aud: "object-host",
				exp: "never",
			}),
		).toString("base64url");
		expect(
			sts.exchange({
				oidcToken: `${tag}.${neverExpires}.${signature}`,
				audience: "object-host",
				subject,
				scope,
				now: NOW,
			}),
		).toMatchObject({ status: "rejected", reason: "oidc-assertion-expired" });
	});

	it("falls back to the bounded static key only when federation is unavailable", async () => {
		const { svid, service } = await issuedSvid();
		const broker = stsBroker(service, { available: false });
		const granted = broker.grantForDeploy({
			svid,
			scope: { port: "database", resource: "shop.db", action: "write" },
			deployId: "deploy-fallback",
			now: NOW,
		});
		expect(granted.status).toBe("granted");
		if (granted.status !== "granted") return;

		expect(granted.grant.credentialSource).toBe("vault-static-key");
		expect(granted.grant.token.startsWith("hobotok_")).toBe(true);
		expect(granted.grant.providerTokenRef).toBeUndefined();
		expect(broker.brokeredCounts).toEqual({ federated: 0, fallback: 1 });
	});
});

describe("rotation narrows scope (accepts an equal-or-narrower scope)", () => {
	it("accepts a narrowing rotation inside the renewal grace window", async () => {
		const service = new IdentityService({
			issuerUrl: ISSUER_URL,
			genesisKeyId: "yard-genesis-2026-07",
			ttlSeconds: 900,
			renewalGraceSeconds: 300,
		});
		const attestor = createFixtureHostAttestor({
			hostId: "host-firecracker-1",
		});
		const document = await attestor.createDocument({
			launchMeasurement: launchMeasurement(),
		});
		const issued = await service.issueSvidFromAttestation({
			attestationDocument: document,
			requestedScope: {
				port: "database",
				resource: "shop.db",
				verbs: ["write", "read"],
			},
			audience: "hobo-gateway",
			agentName: "deployer",
			hostPublicKeys: attestor.publicKeys(),
			knownImageDigests: [IMAGE_DIGEST],
			now: NOW,
		});
		if (issued.status !== "issued") throw new Error("expected issued");

		const narrowed = await service.rotateSvidWithScope({
			identityId: issued.svid.identityId,
			requestedScope: {
				port: "database",
				resource: "shop.db",
				verbs: ["read"],
			},
			now: "2026-06-25T15:14:30.000Z",
		});
		expect(narrowed.status).toBe("rotated");
		if (narrowed.status !== "rotated") return;
		expect(narrowed.svid.scope).toEqual([
			{ port: "database", resource: "shop.db", verbs: ["read"] },
		]);
		expect(narrowed.events[0]?.tenant).toBe("tenant-a");
		const auth = await service.authenticateAtGateway({
			token: narrowed.token,
			audience: "hobo-gateway",
			now: "2026-06-25T15:14:30.000Z",
		});
		expect(auth).toMatchObject({
			status: "authenticated",
			tenant: "tenant-a",
			scope: [{ port: "database", resource: "shop.db", verbs: ["read"] }],
		});
		for (const now of ["not-a-date", "2027-01-01T00:00:00.000Z"])
			expect(
				(
					await service.authenticateAtGateway({
						token: issued.token,
						audience: "hobo-gateway",
						now,
					})
				).status,
			).toBe("denied");
	});
});

describe("grants are bound to the issuing SVID and the current principal", () => {
	const scope = {
		port: "database",
		resource: "shop.db",
		verbs: ["read", "write"],
	};
	const later = (seconds: number) =>
		new Date(Date.parse(NOW) + seconds * 1000).toISOString();

	function brokerFor(service: IdentityService, ttlSeconds = 600) {
		return new TokenBroker({
			vault: createInMemoryVault({
				reference: "tokenref://vault/root-1",
				rootSecret: FIXTURE_ROOT_SECRET,
			}),
			identity: service,
			audience: "provider-sts",
			ttlSeconds,
		});
	}

	it("caps a grant at the SVID expiry and refuses a grant from an expired SVID", async () => {
		const service = fixtureIdentityService({ ttlSeconds: 120 });
		const svid = await issueFixtureSvid(service, {
			tenant: "tenant-a",
			agentName: "deployer",
			scope,
			audience: "hobo-broker",
		});
		const broker = brokerFor(service, 600);
		const granted = broker.grantForDeploy({
			svid,
			scope: { port: "database", resource: "shop.db", action: "read" },
			deployId: "deploy-cap",
			now: NOW,
		});
		if (granted.status !== "granted") throw new Error("expected granted");
		expect(granted.grant.expiresAt).toBe(svid.expiresAt);
		expect(
			broker.useToken({
				grant: granted.grant,
				principal: svid,
				now: later(121),
			}),
		).toMatchObject({ status: "denied", reason: "grant-expired" });
		expect(
			broker.grantForDeploy({
				svid,
				scope: { port: "database", resource: "shop.db", action: "read" },
				deployId: "deploy-late",
				now: later(121),
			}),
		).toMatchObject({ status: "denied", reason: "svid-not-current" });
	});

	it("refuses a grant presented by another tenant's principal and a copied grant", async () => {
		const service = fixtureIdentityService();
		const owner = await issueFixtureSvid(service, {
			tenant: "tenant-a",
			agentName: "deployer",
			scope,
			audience: "hobo-broker",
		});
		const other = await issueFixtureSvid(service, {
			tenant: "tenant-b",
			agentName: "deployer",
			scope,
			audience: "hobo-broker",
		});
		const broker = brokerFor(service);
		const granted = broker.grantForDeploy({
			svid: owner,
			scope: { port: "database", resource: "shop.db", action: "write" },
			deployId: "deploy-x",
			now: NOW,
		});
		if (granted.status !== "granted") throw new Error("expected granted");
		expect(
			broker.useToken({ grant: granted.grant, principal: other, now: NOW }),
		).toMatchObject({ status: "denied", reason: "subject-mismatch" });
		const copied: ScopedTokenGrant = { ...granted.grant };
		expect(
			broker.useToken({ grant: copied, principal: owner, now: NOW }),
		).toMatchObject({ status: "denied", reason: "unknown-grant" });
		expect(
			broker.useToken({ grant: granted.grant, principal: owner, now: NOW }),
		).toMatchObject({ status: "used" });
	});

	it("gives each SVID its own bearer token, refuses a replayed attestation and rotates two identities", async () => {
		const service = fixtureIdentityService({ renewalGraceSeconds: 900 });
		const first = await issueFixtureSvid(service, {
			tenant: "tenant-a",
			agentName: "deployer",
			scope,
			audience: "hobo-broker",
			runId: "run-1",
		});
		const second = await issueFixtureSvid(service, {
			tenant: "tenant-a",
			agentName: "deployer",
			scope,
			audience: "hobo-broker",
			runId: "run-2",
		});
		expect(first.token).not.toBe(second.token);
		await expect(
			issueFixtureSvid(service, {
				tenant: "tenant-a",
				agentName: "deployer",
				scope,
				audience: "hobo-broker",
				runId: "run-1",
			}),
		).rejects.toThrow(/identity-already-issued/);
		service.revokeSvid({
			identityId: first.identityId,
			reason: "left",
			now: NOW,
		});
		expect(
			await service.authenticateAtGateway({
				token: first.token,
				audience: "hobo-broker",
				now: NOW,
			}),
		).toMatchObject({ status: "denied", reason: "identity-not-current" });
		expect(
			await service.authenticateAtGateway({
				token: second.token,
				audience: "hobo-broker",
				now: NOW,
			}),
		).toMatchObject({ status: "authenticated", principal: second });
		const third = await issueFixtureSvid(service, {
			tenant: "tenant-a",
			agentName: "auditor",
			scope,
			audience: "hobo-broker",
		});
		for (const svid of [second, third]) {
			expect(
				(await service.rotateSvid({ identityId: svid.identityId, now: NOW }))
					.status,
			).toBe("rotated");
		}
		expect(
			await service.rotateSvid({ identityId: second.identityId, now: NOW }),
		).toMatchObject({ status: "denied", reason: "identity-already-rotated" });
	});
});
