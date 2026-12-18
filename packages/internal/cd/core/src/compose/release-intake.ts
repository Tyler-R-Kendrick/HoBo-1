import { create } from "@bufbuild/protobuf";
import { parseBudgetPolicyDocumentJson } from "@hobo/core";
import {
	ArtifactKind,
	ArtifactRefSchema,
	FreightOrigin,
	ReleaseBindingRecordSchema,
	type ReleaseRecord,
} from "../_generated/cd_pb.js";
import { checkEntry, checkOpaque } from "../_generated/cue/release/parse.js";
import { parseDigest, sha256Digest } from "../artifacts/digest.js";
import { canonicalJson } from "../freight/canonical.js";
import { objectAt } from "../freight/json.js";
import { refuse } from "../freight/reasons.js";
import { parseRelease, releaseId } from "../freight/release.js";
import type { ReleaseLedger, ReleaseView } from "../freight/release-journal.js";
import {
	DECLARATION_HASH_PARAMETER,
	publisherPrincipal,
} from "../ingest/ingest.js";
import {
	APPLICATION_DECLARATION_HASH,
	type ApplicationReleaseDeps,
	normalizeApplicationRelease,
} from "../ingest/release-normalization.js";
import type {
	CdAuthorizer,
	CdBase,
	CdContext,
	CiArtifactReader,
	CiEventReader,
	Digest,
	FreightLedger,
	Outcome,
	ProvenanceVerifier,
	TrustedPublisherVerifier,
} from "../ports.js";
import {
	type SourceAssurancePolicy,
	verifySourceAssurance,
} from "../provenance/assurance.js";
import type { SourceResolutionResult } from "../sources/resolution.js";
import { successfulRunBytes } from "./application-run.js";

export type SignedOutput = Readonly<{
	key: string;
	path: string;
	encoding: "raw" | "archive";
	statement: Uint8Array;
	bundle: Uint8Array;
}>;
export type ApplicationDelivery = Readonly<{
	release: ReleaseRecord;
	runId: string;
	attempt: number;
	declarationPath: string;
	declarationHash: Digest;
	outputs: readonly SignedOutput[];
	source:
		| Readonly<{ kind: "ci" }>
		| Readonly<{
				kind: "repository" | "manifest" | "attestation";
				reference: Digest;
				publisherToken?: string;
		  }>;
}>;

export type ReleaseIntakeDeps = CdBase &
	ApplicationReleaseDeps &
	Readonly<{
		freight: FreightLedger;
		releases: ReleaseLedger;
		publishers: TrustedPublisherVerifier;
		authorizer: CdAuthorizer;
		policy: Extract<SourceAssurancePolicy, { required: "producer-verified" }>;
		provenance: ProvenanceVerifier;
		ciPipelineId?: string;
		readCiEvents?: CiEventReader;
		readCiArtifact?: CiArtifactReader;
		readExternal?: (
			reference: Digest,
			member: string,
			ctx: CdContext,
		) => Promise<Outcome<SourceResolutionResult>>;
	}>;

const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const invalid = () =>
	refuse(
		"INTEGRITY_MISMATCH",
		"Release selection does not match the signed outputs",
		"Check the declaration, run, attempt and member paths",
	);
const unavailable = () =>
	refuse(
		"SOURCE_PENDING",
		"The selected output is unavailable",
		"Check the producing run, access and retention for this digest",
	);
const denied = () =>
	refuse(
		"UNTRUSTED_PUBLISHER",
		"Publisher is outside release scope",
		"Use an authorized publisher for this tenant and application",
	);

function signedParameters(
	item: SignedOutput,
	input: ApplicationDelivery,
	id: string,
) {
	if (
		!item.statement.byteLength ||
		!item.bundle.byteLength ||
		item.statement.byteLength > 262144 ||
		item.bundle.byteLength > 262144
	)
		return false;
	let statement: ReturnType<typeof parseBudgetPolicyDocumentJson>;
	try {
		statement = parseBudgetPolicyDocumentJson(decoder.decode(item.statement));
	} catch {
		return false;
	}
	const definition = objectAt(
		objectAt(statement, "predicate"),
		"buildDefinition",
	);
	const params = objectAt(definition, "externalParameters");
	return (
		params?.[DECLARATION_HASH_PARAMETER] === input.declarationHash &&
		params.releaseId === id &&
		params.memberKey === item.key &&
		params.runId === input.runId &&
		params.attempt === input.attempt &&
		params.outputPath === item.path &&
		params.declarationPath === input.declarationPath &&
		params.encoding === item.encoding
	);
}

function subjectMap(input: ApplicationDelivery, id: string) {
	if (
		!checkOpaque(input.runId).ok ||
		!Number.isSafeInteger(input.attempt) ||
		input.attempt < 1 ||
		input.declarationHash !== APPLICATION_DECLARATION_HASH ||
		!checkEntry(input.declarationPath).ok ||
		input.outputs.length !== input.release.members.length
	)
		return;
	const subjects = new Map<string, Digest>([
		[input.declarationPath, input.declarationHash],
	]);
	for (const member of input.release.members) {
		const output = input.outputs.find((item) => item.key === member.key);
		const digest =
			member.subject.case === "content"
				? parseDigest(member.subject.value)
				: undefined;
		if (
			!digest ||
			!output ||
			!checkEntry(output.path).ok ||
			subjects.has(output.path) ||
			!["raw", "archive"].includes(output.encoding) ||
			!signedParameters(output, input, id)
		)
			return;
		subjects.set(output.path, digest);
	}
	return subjects;
}

const origins = {
	ci: FreightOrigin.HOBO_CI,
	manifest: FreightOrigin.MANIFEST,
	attestation: FreightOrigin.ATTESTATION,
	repository: FreightOrigin.SOURCE_DISCOVERY,
} as const;

async function record(
	input: ApplicationDelivery,
	deps: ReleaseIntakeDeps,
	ctx: CdContext,
): Promise<Outcome<ReleaseView>> {
	if (
		ctx.tenant !== deps.tenant ||
		!ctx.tenant ||
		!ctx.principal.id ||
		ctx.signal?.aborted ||
		deps.policy.required !== "producer-verified"
	)
		return denied();
	const intakeStartedAt = deps.now();
	const parsed = parseRelease(input.release);
	if (!parsed.ok) return parsed;
	const release = parsed.value;
	const id = releaseId(release);
	const subjects = subjectMap(input, id);
	if (!subjects) return invalid();
	const { source } = input;
	if (
		source.kind !== "ci" &&
		(!["repository", "manifest", "attestation"].includes(source.kind) ||
			!parseDigest(source.reference))
	)
		return invalid();
	const publisher = await publisherPrincipal(
		deps,
		release.app,
		source.kind === "ci" ? undefined : source.publisherToken,
		ctx,
	);
	if (!publisher.ok) return publisher;
	const actx = { ...ctx, principal: publisher.value };
	const authorized = async () => {
		const decision = await deps.authorizer.authorize(
			"freight.record",
			{ bindle: release.app, releaseId: id, source: source.kind },
			actx,
		);
		return decision.ok && !decision.value.proposalOnly && !ctx.signal?.aborted;
	};
	if (!(await authorized())) return denied();
	const existing = await deps.releases.get(id, actx);
	if (existing?.withdrawal) return denied();
	const policy = { ...deps.policy };
	const run = {
		repository: policy.repository,
		pipelineId: deps.ciPipelineId ?? "",
		branch: policy.ref.replace(/^refs\/heads\//u, ""),
		runId: input.runId,
		attempt: input.attempt,
		outputs: subjects,
	};
	const prepared = [];
	let outputs: ReadonlyMap<string, Uint8Array> | undefined;
	for (const output of input.outputs) {
		const digest = subjects.get(output.path);
		if (!digest) return invalid();
		let bytes: Uint8Array | undefined;
		let origin: Digest;
		if (source.kind === "ci") {
			origin = sha256Digest(
				encoder.encode(
					canonicalJson([
						ctx.tenant,
						"ci",
						run.repository,
						run.pipelineId,
						run.branch,
						run.runId,
						run.attempt,
						output.path,
						digest,
					]),
				),
			);
			if (existing) bytes = await deps.artifacts.get(digest);
			if (!bytes) {
				outputs ??= await successfulRunBytes(deps, run, actx);
				bytes = outputs?.get(output.path);
			}
		} else {
			const resolved = await deps.readExternal?.(
				source.reference,
				output.key,
				actx,
			);
			if (!resolved) return unavailable();
			if (!resolved.ok) return resolved;
			if (
				resolved.value.artifact.digest !== digest ||
				!parseDigest(resolved.value.origin)
			)
				return invalid();
			origin = sha256Digest(
				encoder.encode(
					canonicalJson([
						ctx.tenant,
						"external",
						source.reference,
						resolved.value.origin,
						digest,
					]),
				),
			);
			bytes = await deps.artifacts.get(digest);
			if (
				bytes &&
				resolved.value.artifact.sizeBytes !== BigInt(bytes.byteLength)
			)
				return invalid();
		}
		if (!bytes) return unavailable();
		if (sha256Digest(bytes) !== digest) return invalid();
		const snapshot = Uint8Array.from(bytes);
		const artifact = create(ArtifactRefSchema, {
			name: output.path,
			kind: ArtifactKind.PACKAGE,
			digest,
			sizeBytes: BigInt(snapshot.length),
		});
		const assurance = await verifySourceAssurance(
			{
				tenant: deps.tenant,
				policy,
				provenance: deps.provenance,
				artifacts: {
					get: async (key) => (key === digest ? snapshot : undefined),
				},
			},
			{ origin, artifact, statement: output.statement, bundle: output.bundle },
			actx,
		);
		if (!assurance.ok) return assurance;
		if (
			assurance.value.level !== "producer-verified" ||
			assurance.value.digest !== digest
		)
			return denied();
		const evidence = assurance.value.evidenceDigest;
		if (
			source.kind === "ci" &&
			!outputs &&
			!existing?.bindings.some(
				(binding) =>
					binding.key === output.key && binding.evidenceRefs.includes(evidence),
			)
		) {
			outputs = await successfulRunBytes(deps, run, actx);
			if (!outputs) return unavailable();
		}
		prepared.push({
			output,
			bytes: snapshot,
			evidence,
			expiresAt: assurance.value.expiresAt,
		});
	}
	const bindings = [];
	for (const { output, bytes, evidence, expiresAt } of prepared) {
		const normalized = await normalizeApplicationRelease(
			{
				release,
				memberKey: output.key,
				declarationHash: input.declarationHash,
				payload: { kind: output.encoding, bytes },
			},
			deps,
			actx,
		);
		if (!normalized.ok) return normalized;
		if (
			ctx.now() >= expiresAt ||
			deps.policy.version !== policy.version ||
			!(await authorized())
		)
			return denied();
		const freight = await deps.freight.record(
			{ manifest: normalized.value.manifest, origin: origins[source.kind] },
			actx,
		);
		if (!freight.ok) return freight;
		if (
			freight.value.freightId !== normalized.value.freightId ||
			normalized.value.releaseId !== id
		)
			return invalid();
		bindings.push(
			create(ReleaseBindingRecordSchema, {
				key: output.key,
				freightId: freight.value.freightId,
				evidenceRefs: [evidence],
			}),
		);
	}
	if (
		prepared.some((item) => ctx.now() >= item.expiresAt) ||
		deps.policy.version !== policy.version ||
		!(await authorized())
	)
		return denied();
	const ref = sha256Digest(
		encoder.encode(
			canonicalJson([id, ...prepared.map((item) => item.evidence).sort()]),
		),
	);
	return deps.releases.record(
		{ release, bindings, selection: { kind: "manifest", ref } },
		actx,
		intakeStartedAt,
	);
}

export async function adoptApplicationDelivery(
	input: ApplicationDelivery,
	deps: ReleaseIntakeDeps,
	ctx: CdContext,
): Promise<Outcome<ReleaseView>> {
	try {
		if (
			input.outputs.length > 64 ||
			input.outputs.some(
				(item) => item.statement.length > 262144 || item.bundle.length > 262144,
			)
		)
			return invalid();
		return await record(structuredClone(input), deps, ctx);
	} catch {
		return unavailable();
	}
}
