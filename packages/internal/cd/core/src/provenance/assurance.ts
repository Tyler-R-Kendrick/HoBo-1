import { clone, equals, toJson } from "@bufbuild/protobuf";
import { parseBudgetPolicyDocumentJson } from "@hobo/core";
import {
	containsProviderCredential,
	EMBEDDED_ACCESS_CREDENTIAL,
} from "@hobo/secrets-locators/credential-patterns";
import {
	type ArtifactRef,
	type ProvenanceRef,
	type ProviderRevisionRecord,
	ProviderRevisionRecordSchema,
} from "../_generated/cd_pb.js";
import { checkProviderRevisionRecord } from "../_generated/cue/release/parse.js";
import { parseDigest, sha256Digest } from "../artifacts/digest.js";
import { canonicalJson } from "../freight/canonical.js";
import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	objectAt,
} from "../freight/json.js";
import type {
	ArtifactStore,
	CdContext,
	Digest,
	Outcome,
	ProvenanceVerifier,
} from "../ports.js";
import { isCompactJwt } from "./hobo-jwt.js";
import { PROVENANCE_REASON, refuseProvenance } from "./reasons.js";

export type SourceAssurance = Readonly<{
	policyVersion: Digest;
	evidenceDigest: Digest;
	verifiedAt: number;
}> &
	(
		| Readonly<{ level: "byte-verified"; digest: Digest }>
		| Readonly<{
				level: "producer-verified";
				digest: Digest;
				provenance: ProvenanceRef;
				expiresAt: number;
		  }>
		| Readonly<{
				level: "provider-revision-only";
				revision: ProviderRevisionRecord;
		  }>
	);

type ProducerPins = Readonly<{
	required: "producer-verified";
	builderId: string;
	signerIdentity: string;
	issuer: string;
	repository: string;
	workflow: string;
	ref: string;
	maxAgeMs: number;
	clockSkewMs: number;
}>;

export type SourceAssurancePolicy = Readonly<{ version: Digest }> &
	(
		| ProducerPins
		| Readonly<{ required: "byte-verified" | "provider-revision-only" }>
	);

export type SourceAssuranceDeps = Readonly<{
	tenant: string;
	policy: SourceAssurancePolicy;
	artifacts?: Pick<ArtifactStore, "get">;
	provenance?: ProvenanceVerifier;
	readRevision?: (
		revision: ProviderRevisionRecord,
		ctx: CdContext,
	) => Promise<ProviderRevisionRecord | undefined>;
}>;

type Subject =
	| Readonly<{
			artifact: ArtifactRef;
			origin: Digest;
			statement?: Uint8Array;
			bundle?: Uint8Array;
	  }>
	| Readonly<{ revision: ProviderRevisionRecord }>;

const decoder = new TextDecoder("utf-8", { fatal: true });

function workflowMatches(statement: Uint8Array, pins: ProducerPins) {
	const raw = parseBudgetPolicyDocumentJson(decoder.decode(statement));
	const predicate = objectAt(raw, "predicate");
	const definition = objectAt(predicate, "buildDefinition");
	const parameters = objectAt(definition, "externalParameters");
	const workflow = objectAt(parameters, "workflow");
	return (
		workflow !== undefined &&
		workflow.repository === pins.repository &&
		workflow.path === pins.workflow &&
		workflow.ref === pins.ref
	);
}

function signedWindow(bundle: Uint8Array, tenant: string, maxAgeMs: number) {
	const text = decoder.decode(bundle).trim();
	if (isCompactJwt(text)) {
		const encoded = text.split(".")[1];
		if (!encoded) return;
		const claims = parseBudgetPolicyDocumentJson(
			decoder.decode(Buffer.from(encoded, "base64url")),
		);
		if (
			!isJsonObject(claims) ||
			claims.tenant !== tenant ||
			!isJsonNumber(claims.iat) ||
			!isJsonNumber(claims.exp)
		)
			return;
		const issuedAt = claims.iat * 1000;
		return {
			issuedAt,
			expiresAt: Math.min(issuedAt + maxAgeMs, claims.exp * 1000),
		};
	}
	const raw = parseBudgetPolicyDocumentJson(text);
	const entries = objectAt(raw, "verificationMaterial")?.tlogEntries;
	if (!isJsonArray(entries) || !entries.length) return;
	let issuedAt = 0;
	let expiresAt = Number.MAX_SAFE_INTEGER;
	for (const entry of entries) {
		const signature = objectAt(entry, "inclusionPromise")?.signedEntryTimestamp;
		if (
			!isJsonObject(entry) ||
			!isJsonString(entry.integratedTime) ||
			!isJsonString(signature) ||
			!signature
		)
			return;
		const time = Number(entry.integratedTime) * 1000;
		if (
			!Number.isSafeInteger(time) ||
			time <= 0 ||
			!Number.isSafeInteger(time + maxAgeMs)
		)
			return;
		issuedAt = Math.max(issuedAt, time);
		expiresAt = Math.min(expiresAt, time + maxAgeMs);
	}
	return { issuedAt, expiresAt };
}

function mismatch(message: string) {
	return refuseProvenance(PROVENANCE_REASON.subjectMismatch, message);
}

function unavailable() {
	return refuseProvenance(
		PROVENANCE_REASON.verifierUnconfigured,
		"source verification unavailable or authority changed",
	);
}

async function verifyProvider(
	deps: SourceAssuranceDeps,
	revision: ProviderRevisionRecord,
	ctx: CdContext,
): Promise<Outcome<SourceAssurance>> {
	if (deps.policy.required !== "provider-revision-only")
		return mismatch("a provider revision cannot prove artifact bytes");
	if (!deps.readRevision) return unavailable();
	const wire = toJson(ProviderRevisionRecordSchema, revision);
	const reference = canonicalJson(wire);
	if (
		revision.$unknown?.length ||
		!checkProviderRevisionRecord(wire).ok ||
		containsProviderCredential(reference) ||
		EMBEDDED_ACCESS_CREDENTIAL.test(reference)
	)
		return mismatch("invalid revision");
	const observed = await deps.readRevision(
		clone(ProviderRevisionRecordSchema, revision),
		ctx,
	);
	if (!observed) return unavailable();
	if (!equals(ProviderRevisionRecordSchema, revision, observed))
		return mismatch("provider revision differs from selection");
	const evidenceDigest = sha256Digest(new TextEncoder().encode(reference));
	return {
		ok: true,
		value: {
			level: "provider-revision-only",
			revision,
			policyVersion: deps.policy.version,
			evidenceDigest,
			verifiedAt: ctx.now(),
		},
	};
}

async function verifyBytes(
	deps: SourceAssuranceDeps,
	input: Extract<Subject, { artifact: ArtifactRef }>,
	ctx: CdContext,
): Promise<Outcome<SourceAssurance>> {
	const { policy } = deps;
	const { artifact, statement, bundle } = input;
	const digest = parseDigest(artifact.digest);
	if (!digest || !parseDigest(input.origin))
		return mismatch("invalid content or origin digest");
	const bytes = await deps.artifacts?.get(digest);
	if (!bytes || ctx.signal?.aborted) return unavailable();
	if (
		BigInt(bytes.byteLength) !== artifact.sizeBytes ||
		sha256Digest(bytes) !== digest
	)
		return mismatch("acquired bytes differ from pinned artifact");
	if (
		policy.required === "byte-verified" ||
		policy.required === "provider-revision-only"
	) {
		return {
			ok: true,
			value: {
				level: "byte-verified",
				policyVersion: policy.version,
				digest,
				evidenceDigest: sha256Digest(
					new TextEncoder().encode(
						canonicalJson({ digest, origin: input.origin }),
					),
				),
				verifiedAt: ctx.now(),
			},
		};
	}
	if (!deps.provenance || policy.required !== "producer-verified")
		return unavailable();
	if (!statement || !bundle)
		return refuseProvenance(
			PROVENANCE_REASON.unsigned,
			"producer proof required",
		);
	if (
		!policy.builderId ||
		!policy.signerIdentity ||
		!policy.issuer ||
		!policy.repository ||
		!policy.workflow ||
		!policy.ref ||
		!Number.isSafeInteger(policy.clockSkewMs) ||
		policy.clockSkewMs < 0 ||
		!Number.isSafeInteger(policy.maxAgeMs) ||
		policy.maxAgeMs <= 0
	)
		return unavailable();
	const result = await deps.provenance.verify(
		{
			statement,
			bundle,
			subjects: [artifact],
			trustedBuilderIds: [policy.builderId],
			trustedSignerIdentities: [policy.signerIdentity],
		},
		ctx,
	);
	if (!result.ok)
		return refuseProvenance(
			Object.values(PROVENANCE_REASON).find(
				(value) => value === result.reasons[0]?.code,
			) ?? PROVENANCE_REASON.signatureInvalid,
			"producer verification failed",
		);
	const [provenance] = result.value;
	if (
		result.value.length !== 1 ||
		!provenance?.verified ||
		provenance.statementDigest !== sha256Digest(statement) ||
		provenance.subjectDigests.length !== 1 ||
		provenance.subjectDigests[0] !== digest
	)
		return mismatch("unverified statement or subject");
	if (provenance.issuer !== policy.issuer)
		return refuseProvenance(
			PROVENANCE_REASON.issuerUntrusted,
			"untrusted producer issuer",
		);
	if (
		provenance.builderId !== policy.builderId ||
		provenance.signerIdentity !== policy.signerIdentity ||
		!workflowMatches(statement, policy)
	)
		return refuseProvenance(
			PROVENANCE_REASON.signerUntrusted,
			"producer or workflow does not match operator policy",
		);
	const window = signedWindow(bundle, ctx.tenant, policy.maxAgeMs);
	const verifiedAt = ctx.now();
	if (
		!Number.isSafeInteger(verifiedAt) ||
		!window ||
		!Number.isSafeInteger(window.issuedAt) ||
		!Number.isSafeInteger(window.expiresAt) ||
		window.issuedAt > verifiedAt + policy.clockSkewMs ||
		verifiedAt >= window.expiresAt ||
		window.expiresAt <= window.issuedAt
	)
		return refuseProvenance(
			PROVENANCE_REASON.signatureInvalid,
			"producer proof outside its validity window",
		);
	const evidenceDigest = sha256Digest(
		new TextEncoder().encode(
			canonicalJson({
				statement: provenance.statementDigest,
				origin: input.origin,
				signature: sha256Digest(bundle),
			}),
		),
	);
	return {
		ok: true,
		value: {
			level: "producer-verified",
			digest,
			policyVersion: policy.version,
			evidenceDigest,
			verifiedAt,
			expiresAt: window.expiresAt,
			provenance,
		},
	};
}

export async function verifySourceAssurance(
	deps: SourceAssuranceDeps,
	subject: Subject,
	ctx: CdContext,
): Promise<Outcome<SourceAssurance>> {
	try {
		if (
			!Number.isSafeInteger(ctx.now()) ||
			!deps.tenant ||
			deps.tenant !== ctx.tenant ||
			ctx.signal?.aborted ||
			!parseDigest(deps.policy.version)
		)
			return unavailable();
		if ("revision" in subject && "artifact" in subject)
			return mismatch("ambiguous subject");
		if (
			"artifact" in subject &&
			((subject.statement?.length ?? 0) > 262_144 ||
				(subject.bundle?.length ?? 0) > 262_144)
		)
			return refuseProvenance(
				PROVENANCE_REASON.bundleInvalid,
				"attestation exceeds the document limit",
			);
		const input = structuredClone(subject);
		const snapshot = { ...deps, policy: { ...deps.policy } };
		const result =
			"revision" in input
				? await verifyProvider(snapshot, input.revision, ctx)
				: await verifyBytes(snapshot, input, ctx);
		if (
			ctx.signal?.aborted ||
			deps.policy.version !== snapshot.policy.version ||
			ctx.tenant !== snapshot.tenant ||
			deps.tenant !== snapshot.tenant ||
			deps.provenance !== snapshot.provenance
		)
			return unavailable();
		return result;
	} catch {
		return unavailable();
	}
}
