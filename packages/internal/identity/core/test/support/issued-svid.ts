import {
	createSign,
	generateKeyPairSync,
	type KeyPairKeyObjectResult,
} from "node:crypto";
import {
	type ActiveSvidRecord,
	createFixtureHostAttestor,
	IdentityService,
	JWT_ALGORITHM,
	type KmsLike,
	type ScopeEntry,
} from "../../src/index.js";

export const FIXTURE_ISSUER_URL = "https://identity.yard.example";
export const FIXTURE_NOW = "2026-06-25T15:00:00.000Z";
const IMAGE_DIGEST =
	"sha256:aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const CODE_DIGEST =
	"sha256:bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";

export function fixtureIdentityService(
	options: {
		ttlSeconds?: number;
		renewalGraceSeconds?: number;
		kms?: KmsLike;
	} = {},
): IdentityService {
	return new IdentityService({
		issuerUrl: FIXTURE_ISSUER_URL,
		genesisKeyId: "yard-genesis-2026-07",
		...options,
	});
}

export async function issueFixtureSvid(
	service: IdentityService,
	input: {
		tenant: string;
		agentName: string;
		scope: ScopeEntry;
		audience: string;
		now?: string;
		runId?: string;
	},
): Promise<ActiveSvidRecord> {
	const now = input.now ?? FIXTURE_NOW;
	const nowMs = Date.parse(now);
	const attestor = createFixtureHostAttestor({ hostId: "host-firecracker-1" });
	const document = await attestor.createDocument({
		launchMeasurement: {
			runId: input.runId ?? `run-${input.tenant}-${input.agentName}`,
			tenant: input.tenant,
			parentPrincipal: { kind: "user", id: "user:platform-admin" },
			codeVersion: { digest: CODE_DIGEST, version: "git:fixture" },
			componentImageDigest: IMAGE_DIGEST,
			hostId: "host-firecracker-1",
			issuedAt: new Date(nowMs - 30_000).toISOString(),
			expiresAt: new Date(nowMs + 60_000).toISOString(),
			nonce: `nonce-${input.tenant}-${input.agentName}-${nowMs}`,
			isolationTier: "firecracker-microvm",
		},
		claimed: {
			tenant: input.tenant,
			parentPrincipal: { kind: "user", id: "user:platform-admin" },
		},
	});
	const issued = await service.issueSvidFromAttestation({
		attestationDocument: document,
		requestedScope: input.scope,
		audience: input.audience,
		agentName: input.agentName,
		hostPublicKeys: attestor.publicKeys(),
		knownImageDigests: [IMAGE_DIGEST],
		now,
	});
	if (issued.status !== "issued") {
		throw new Error(`fixture SVID was not issued: ${issued.reason}`);
	}
	return issued.svid;
}

let sharedPair: KeyPairKeyObjectResult | undefined;

export function sharedKeyKms(): KmsLike {
	sharedPair ??= generateKeyPairSync("rsa", { modulusLength: 2048 });
	const pair = sharedPair;
	const kids = new Set<string>();
	return {
		hasKey: (kid) => kids.has(kid),
		generateRsaKey(kid) {
			if (kids.has(kid)) throw new Error(`KMS key already exists: ${kid}`);
			kids.add(kid);
		},
		sign(kid, payload) {
			if (!kids.has(kid)) throw new Error(`unknown KMS key: ${kid}`);
			return createSign("RSA-SHA256")
				.update(payload)
				.end()
				.sign(pair.privateKey);
		},
		publicJwk(kid) {
			if (!kids.has(kid)) throw new Error(`unknown KMS key: ${kid}`);
			return {
				...pair.publicKey.export({ format: "jwk" }),
				kid,
				alg: JWT_ALGORITHM,
				use: "sig",
			};
		},
	};
}
