import {
	type AttestationDocument,
	createFixtureHostAttestor,
	verifyWorkloadAttestation,
} from "./attestation.js";
import {
	type Authority,
	type Capability,
	createCapabilityMint,
	type ScopeEntry,
	scopeCovers,
} from "./capability.js";
import {
	createIdentityIssuedEvent,
	createIdentityRevokedEvent,
	createIdentityRotatedEvent,
	type IdentityEvent,
	validateIdentityEvent,
} from "./events.js";
import {
	createInMemoryKms,
	type JwtSvidClaims,
	JwtSvidIssuer,
	type KmsLike,
	verifyJwtWithJwks,
} from "./issuer.js";

export const IDENTITY_BOUNDARY_SCHEMA = "hobo.identity-boundary/v1";

export type { ScopeEntry };

export interface RotateSvidInput {
	identityId: string;
	now?: string;
}

export type ActiveSvidRecord = Capability<"svid"> &
	Readonly<{
		identityId: string;
		subject: string;
		token: string;
		audience: string;
		scope: readonly ScopeEntry[];
		expiresAt: string;
		signerKid: string;
	}>;

type SvidStanding = "live" | "renewed" | "retired";

export type RevokeSvidResult =
	| Readonly<{ status: "revoked"; events: readonly IdentityEvent[] }>
	| Readonly<{
			status: "denied";
			reason: string;
			events: readonly IdentityEvent[];
	  }>;

export type IssueSvidResult =
	| Readonly<{
			status: "issued";
			svid: ActiveSvidRecord;
			token: string;
			events: readonly IdentityEvent[];
	  }>
	| Readonly<{
			status: "denied";
			reason: string;
			events: readonly IdentityEvent[];
	  }>;

export type RotateSvidResult =
	| Readonly<{
			status: "rotated";
			svid: ActiveSvidRecord;
			previousIdentityId: string;
			token: string;
			events: readonly IdentityEvent[];
	  }>
	| Readonly<{
			status: "denied";
			reason: string;
			events: readonly IdentityEvent[];
	  }>;

export type GatewayAuthResult =
	| Readonly<{
			status: "authenticated";
			subject: string;
			tenant: string;
			scope: readonly ScopeEntry[];
			principal: ActiveSvidRecord;
	  }>
	| Readonly<{ status: "denied"; reason: string }>;

export class IdentityService {
	readonly issuerUrl: string;
	readonly ttlSeconds: number;
	readonly renewalGraceSeconds: number;
	private issuer: JwtSvidIssuer;
	readonly events: IdentityEvent[] = [];
	private readonly svids = createCapabilityMint("svid");
	private readonly standing = new Map<
		string,
		{ record: ActiveSvidRecord; standing: SvidStanding }
	>();
	private readonly byToken = new Map<string, string>();
	readonly activeSvids = new Map<string, ActiveSvidRecord>();
	private seq = 0;

	constructor(options: {
		issuerUrl: string;
		kms?: KmsLike;
		genesisKeyId: string;
		ttlSeconds?: number;
		renewalGraceSeconds?: number;
	}) {
		const kms = options.kms ?? createInMemoryKms();
		if (!kms.hasKey(options.genesisKeyId)) {
			kms.generateRsaKey(options.genesisKeyId);
		}
		this.issuerUrl = options.issuerUrl;
		this.ttlSeconds = options.ttlSeconds ?? 900;
		this.renewalGraceSeconds = options.renewalGraceSeconds ?? 300;
		this.issuer = new JwtSvidIssuer({
			issuerUrl: options.issuerUrl,
			kms,
			activeKeyId: options.genesisKeyId,
			jwksKeyIds: [options.genesisKeyId],
		});
	}

	discovery() {
		return this.issuer.discovery();
	}

	currentSvid(identityId: string): ActiveSvidRecord | undefined {
		const entry = this.standing.get(identityId);
		return entry &&
			entry.standing !== "retired" &&
			this.activeSvids.get(identityId) === entry.record
			? entry.record
			: undefined;
	}

	isCurrent(principal: ActiveSvidRecord, now: string): boolean {
		if (!this.svids.owns(principal)) return false;
		const nowMs = Date.parse(now);
		if (!Number.isFinite(nowMs)) return false;
		return (
			this.currentSvid(principal.identityId) === principal &&
			nowMs < Date.parse(principal.authority.expiresAt)
		);
	}

	jwks() {
		return this.issuer.jwks();
	}

	contractEvidence() {
		return {
			ok: true,
			schema: IDENTITY_BOUNDARY_SCHEMA,
			events: ["identity.Issued", "identity.Rotated"],
		};
	}

	async issueSvidFromAttestation(input: {
		attestationDocument: AttestationDocument;
		requestedScope: ScopeEntry;
		audience: string;
		agentName: string;
		hostPublicKeys: readonly {
			hostId: string;
			keyId: string;
			verificationKey: string;
		}[];
		knownImageDigests: readonly string[];
		now?: string;
	}): Promise<IssueSvidResult> {
		const nowIso = input.now ?? new Date().toISOString();
		const nowSeconds = Math.floor(Date.parse(nowIso) / 1000);
		const verdict = verifyWorkloadAttestation(input.attestationDocument, {
			knownImageDigests: input.knownImageDigests,
			hostPublicKeys: input.hostPublicKeys,
			now: nowIso,
		});

		if (verdict.state !== "attested") {
			return { status: "denied", reason: verdict.reason, events: [] };
		}

		const tenant = verdict.binding.tenant;
		const subject = `spiffe://yard/${tenant}/agent/${input.agentName}`;
		const identityId = `svid-${input.agentName}-${verdict.binding.runId}`;
		if (this.standing.has(identityId)) {
			return {
				status: "denied",
				reason: "identity-already-issued",
				events: [],
			};
		}
		const svidRef = `tokenref://identity/svid/${identityId}`;
		const expiresAt = new Date(
			Date.parse(nowIso) + this.ttlSeconds * 1000,
		).toISOString();

		const claims: JwtSvidClaims = {
			sub: subject,
			aud: input.audience,
			tenant,
			parentPrincipal: verdict.binding.parentPrincipal,
			codeVersion: verdict.binding.codeVersion,
			scope: [input.requestedScope],
			jti: identityId,
			iat: nowSeconds,
			nbf: nowSeconds,
			exp: nowSeconds + this.ttlSeconds,
		};

		const token = await this.issuer.signJwtSvid(claims);
		const record = this.mintSvid(
			{
				subject,
				tenant,
				namespace: input.audience,
				scope: [input.requestedScope],
				expiresAt,
			},
			{ identityId, token, signerKid: this.issuer.activeKeyId },
		);
		this.standing.set(identityId, { record, standing: "live" });
		this.activeSvids.set(identityId, record);
		this.byToken.set(token, identityId);

		const event = createIdentityIssuedEvent({
			identityId,
			subject,
			svidRef,
			scope: [input.requestedScope],
			expiresAt,
			tenant,
			seq: this.nextSeq(),
			time: nowIso,
		});
		validateIdentityEvent(event);
		this.events.push(event);

		return { status: "issued", svid: record, token, events: [event] };
	}

	async rotateSvid(input: {
		identityId: string;
		now?: string;
		nextKeyId?: string;
	}): Promise<RotateSvidResult> {
		const rotatable = this.rotatable(input.identityId);
		if (rotatable.ok === false) {
			return { status: "denied", reason: rotatable.reason, events: [] };
		}
		const current = rotatable.record;
		return this.rotateRecord(current, input, current.scope);
	}

	revokeSvid(input: {
		identityId: string;
		reason: string;
		now?: string;
	}): RevokeSvidResult {
		const entry = this.standing.get(input.identityId);
		if (!entry) {
			return { status: "denied", reason: "unknown-identity", events: [] };
		}
		const nowIso = input.now ?? new Date().toISOString();
		if (!Number.isFinite(Date.parse(nowIso))) {
			return { status: "denied", reason: "invalid-time", events: [] };
		}
		entry.standing = "retired";
		this.activeSvids.delete(input.identityId);
		const event = createIdentityRevokedEvent({
			identityId: input.identityId,
			subject: entry.record.subject,
			reason: input.reason,
			tenant: entry.record.authority.tenant,
			seq: this.nextSeq(),
			time: nowIso,
		});
		validateIdentityEvent(event);
		this.events.push(event);
		return { status: "revoked", events: [event] };
	}

	private rotatable(
		identityId: string,
	): { ok: true; record: ActiveSvidRecord } | { ok: false; reason: string } {
		const entry = this.standing.get(identityId);
		if (!entry) return { ok: false, reason: "unknown-identity" };
		if (entry.standing === "renewed") {
			return { ok: false, reason: "identity-already-rotated" };
		}
		if (
			entry.standing === "retired" ||
			this.activeSvids.get(identityId) !== entry.record
		) {
			return { ok: false, reason: "identity-retired" };
		}
		return { ok: true, record: entry.record };
	}

	private mintSvid(
		authority: Authority,
		fields: { identityId: string; token: string; signerKid: string },
	): ActiveSvidRecord {
		return this.svids.mint(authority, {
			...fields,
			subject: authority.subject,
			audience: authority.namespace,
			scope: authority.scope,
			expiresAt: authority.expiresAt,
		});
	}

	private async rotateRecord(
		current: ActiveSvidRecord,
		input: { now?: string; nextKeyId?: string },
		scope: readonly ScopeEntry[],
	): Promise<RotateSvidResult> {
		const nowIso = input.now ?? new Date().toISOString();
		if (!Number.isFinite(Date.parse(nowIso))) {
			return { status: "denied", reason: "invalid-time", events: [] };
		}
		const nowSeconds = Math.floor(Date.parse(nowIso) / 1000);
		const expiresMs = Date.parse(current.expiresAt);
		const graceStartMs = expiresMs - this.renewalGraceSeconds * 1000;
		if (Date.parse(nowIso) < graceStartMs) {
			return {
				status: "denied",
				reason: "rotation-outside-renewal-grace",
				events: [],
			};
		}

		const rotation =
			this.events.filter((e) => e.type === "identity.Rotated").length + 1;
		const nextKeyId =
			input.nextKeyId ?? `${this.issuer.activeKeyId}-r${rotation}`;
		if (this.issuer.kms.hasKey(nextKeyId)) {
			return { status: "denied", reason: "signing-key-exists", events: [] };
		}
		this.issuer = this.issuer.rotateSigningKey(nextKeyId);

		const newIdentityId = `${current.identityId}-r${rotation}`;
		const svidRef = `tokenref://identity/svid/${newIdentityId}`;
		const expiresAt = new Date(
			Date.parse(nowIso) + this.ttlSeconds * 1000,
		).toISOString();

		const claims: JwtSvidClaims = {
			sub: current.subject,
			aud: current.audience,
			tenant: current.authority.tenant,
			parentPrincipal: { kind: "agent", id: current.identityId },
			codeVersion: {
				digest:
					"sha256:0000000000000000000000000000000000000000000000000000000000000000",
				version: "rotation",
			},
			scope,
			jti: newIdentityId,
			iat: nowSeconds,
			nbf: nowSeconds,
			exp: nowSeconds + this.ttlSeconds,
		};

		const token = await this.issuer.signJwtSvid(claims);
		const record = this.mintSvid(
			{
				subject: current.subject,
				tenant: current.authority.tenant,
				namespace: current.authority.namespace,
				scope,
				expiresAt,
			},
			{
				identityId: newIdentityId,
				token,
				signerKid: this.issuer.activeKeyId,
			},
		);
		const predecessor = this.standing.get(current.identityId);
		if (predecessor) {
			predecessor.standing = scopeCovers(scope, current.scope)
				? "renewed"
				: "retired";
			if (predecessor.standing === "retired") {
				this.activeSvids.delete(current.identityId);
			}
		}
		this.standing.set(newIdentityId, { record, standing: "live" });
		this.activeSvids.set(newIdentityId, record);
		this.byToken.set(token, newIdentityId);

		const event = createIdentityRotatedEvent({
			identityId: newIdentityId,
			previousIdentityId: current.identityId,
			subject: current.subject,
			svidRef,
			expiresAt,
			tenant: claims.tenant,
			seq: this.nextSeq(),
			time: nowIso,
		});
		validateIdentityEvent(event);
		this.events.push(event);

		return {
			status: "rotated",
			svid: record,
			previousIdentityId: current.identityId,
			token,
			events: [event],
		};
	}

	async rotateSvidWithScope(input: {
		identityId: string;
		requestedScope: ScopeEntry;
		now?: string;
	}): Promise<RotateSvidResult> {
		const rotatable = this.rotatable(input.identityId);
		if (rotatable.ok === false) {
			return { status: "denied", reason: rotatable.reason, events: [] };
		}
		const current = rotatable.record;
		if (!scopeCovers(current.scope, [input.requestedScope])) {
			return {
				status: "denied",
				reason: "scope-widening-requires-live-identity",
				events: [],
			};
		}
		const rotateInput: RotateSvidInput = {
			identityId: input.identityId,
		};
		if (input.now !== undefined) {
			rotateInput.now = input.now;
		}
		return this.rotateRecord(current, rotateInput, [
			Object.freeze({
				...input.requestedScope,
				verbs: Object.freeze([...input.requestedScope.verbs]),
			}),
		]);
	}

	async authenticateAtGateway(input: {
		token: string;
		audience: string;
		now?: string;
	}): Promise<GatewayAuthResult> {
		const nowIso = input.now ?? new Date().toISOString();
		const nowSeconds = Math.floor(Date.parse(nowIso) / 1000);
		if (!Number.isFinite(nowSeconds)) {
			return { status: "denied", reason: "invalid-time" };
		}
		try {
			const verified = await verifyJwtWithJwks(input.token, this.jwks(), {
				issuer: this.issuerUrl,
				audience: input.audience,
				now: nowSeconds,
			});
			const identityId = this.byToken.get(input.token);
			const principal =
				identityId === undefined ? undefined : this.currentSvid(identityId);
			if (!principal) {
				return { status: "denied", reason: "identity-not-current" };
			}
			if (
				verified.claims.sub !== principal.subject ||
				verified.claims.tenant !== principal.authority.tenant
			) {
				return { status: "denied", reason: "identity-claims-mismatch" };
			}
			return {
				status: "authenticated",
				subject: principal.subject,
				tenant: principal.authority.tenant,
				scope: principal.scope,
				principal,
			};
		} catch (error) {
			return {
				status: "denied",
				reason:
					error instanceof Error ? error.message : "authentication-failed",
			};
		}
	}

	getAuditEvents(): readonly IdentityEvent[] {
		return [...this.events];
	}

	private nextSeq(): number {
		this.seq += 1;
		return this.seq;
	}
}

export {
	createFixtureHostAttestor,
	createInMemoryKms,
	verifyJwtWithJwks,
	verifyWorkloadAttestation,
};
