import { clone, create, toJson } from "@bufbuild/protobuf";
import {
	ArtifactKind,
	type ArtifactRef,
	ArtifactRefSchema,
	type DiscoveredArtifactRecord,
	DiscoveredArtifactRecordSchema,
	ReasonRecordSchema,
	type SubscriptionRecord,
	SubscriptionRecordSchema,
} from "../_generated/cd_pb.js";
import {
	checkSourceArtifactRef,
	checkSourceLocator,
	checkSourceSlug,
} from "../_generated/cue/unnamed/parse.js";
import { ARTIFACT_REASON, ArtifactStoreError } from "../artifacts/reasons.js";
import { storeCoordinate } from "../artifacts/store.js";
import type {
	ArtifactStore,
	CdContext,
	Digest,
	Outcome,
	Refusal,
	SubscriptionDriver,
} from "../ports.js";
import { canonical, isDigest, sha256Digest } from "./json.js";
import { retryAfterMs, SOURCE_REASON } from "./reasons.js";

export type SourceResolutionInput = Readonly<{
	source: string;
	subscription: SubscriptionRecord;
	artifact: DiscoveredArtifactRecord;
	signal: AbortSignal;
}>;

export interface SourceResolutionPort {
	lookup(
		input: SourceResolutionInput,
		ctx: CdContext,
	): Promise<Outcome<ArtifactRef>>;
	stream(
		input: SourceResolutionInput,
		ctx: CdContext,
	): Promise<
		Outcome<
			Readonly<{
				origin: string;
				body: ReadableStream<Uint8Array>;
			}>
		>
	>;
	evidence?(
		input: SourceResolutionInput,
		ctx: CdContext,
	): Promise<Outcome<readonly Digest[]>>;
}

export interface SourceResolutionBindings {
	readonly tenant: string;
	readonly artifacts: ArtifactStore;
	authorize(input: SourceResolutionInput, ctx: CdContext): Promise<boolean>;
	allowsOrigin(origin: string, input: SourceResolutionInput): boolean;
}

export type SourceResolutionResult = Readonly<{
	artifact: ArtifactRef;
	origin: Digest;
	evidence: readonly Digest[];
}>;

const MAX_BYTES = 512 * 1024 * 1024;
const messages = {
	SOURCE_DENIED:
		"Use a currently authorized source in the same tenant and an allowed origin.",
	SOURCE_PENDING:
		"Retry the pinned subject when the source and store are available.",
	SOURCE_CANCELLED: "Resume the same pinned subject with a fresh signal.",
	SOURCE_UNSUPPORTED: "Bind a resolution-capable driver for this source.",
	INTEGRITY_MISMATCH:
		"Quarantine the candidate and verify the original subject, byte count and digest.",
	LIMIT_EXCEEDED:
		"Supply an upstream output within the 512 MiB download limit and the configured store limit.",
} as const;

function reject(code: keyof typeof messages, retry?: number): Refusal {
	return {
		ok: false,
		reasons: [
			create(ReasonRecordSchema, {
				code,
				message: code,
				remediation: messages[code],
				subject: retry === undefined ? "" : `retry-after-ms:${retry}`,
			}),
		],
	};
}

function refused(result: Refusal): Refusal {
	const codes = result.reasons.map((item) => item.code);
	if (
		codes.some(
			(code) =>
				code === "INTEGRITY_MISMATCH" ||
				code === ARTIFACT_REASON.digestMismatch ||
				code === ARTIFACT_REASON.corrupt ||
				code === ARTIFACT_REASON.sizeMismatch,
		)
	)
		return reject("INTEGRITY_MISMATCH");
	if (
		codes.some(
			(code) =>
				code === "SOURCE_UNSUPPORTED" ||
				code === SOURCE_REASON.driverUnavailable,
		)
	)
		return reject("SOURCE_UNSUPPORTED");
	if (
		codes.includes("LIMIT_EXCEEDED") ||
		codes.includes(ARTIFACT_REASON.tooLarge)
	)
		return reject("LIMIT_EXCEEDED");
	if (codes.includes("SOURCE_CANCELLED")) return reject("SOURCE_CANCELLED");
	if (
		codes.length &&
		codes.every(
			(code) =>
				code === "SOURCE_PENDING" ||
				code === SOURCE_REASON.rateLimited ||
				code === SOURCE_REASON.notFound ||
				code === SOURCE_REASON.unreachable,
		)
	)
		return reject("SOURCE_PENDING", retryAfterMs(result.reasons));
	return reject("SOURCE_DENIED");
}

function inScope(
	driver: SubscriptionDriver,
	request: SourceResolutionInput,
	ctx: CdContext,
	bound: SourceResolutionBindings,
) {
	return (
		ctx.tenant.trim() !== "" &&
		ctx.tenant === bound.tenant &&
		ctx.principal.id.trim() !== "" &&
		checkSourceSlug(request.source).ok &&
		checkSourceSlug(request.subscription.name).ok &&
		request.subscription.kind === driver.kind &&
		request.artifact.source === request.source &&
		request.artifact.subscription === request.subscription.name
	);
}

function contentIdentity(expected: ArtifactRef, actual: ArtifactRef): boolean {
	return (
		expected.coordinate === actual.coordinate &&
		expected.digest === actual.digest &&
		expected.kind === actual.kind &&
		expected.name === actual.name &&
		expected.sizeBytes === actual.sizeBytes &&
		expected.mediaType === actual.mediaType &&
		expected.ecosystem === actual.ecosystem
	);
}

function safeMetadata(ref: ArtifactRef) {
	if (/^https?:/iu.test(ref.coordinate)) {
		let url: URL;
		try {
			url = new URL(ref.coordinate);
		} catch {
			return false;
		}
		if (
			url.protocol !== "https:" ||
			url.username ||
			url.password ||
			url.search ||
			url.hash
		)
			return false;
	}

	return (
		checkSourceArtifactRef(toJson(ArtifactRefSchema, ref)).ok &&
		checkSourceLocator(ref.coordinate).ok &&
		ref.kind !== ArtifactKind.UNSPECIFIED &&
		ref.name.length > 0 &&
		checkSourceLocator(ref.name).ok &&
		!/[?&#]|:\/\//u.test(ref.name) &&
		(ref.mediaType === "" ||
			/^[A-Za-z0-9.+_-]+\/[A-Za-z0-9.+_-]+$/u.test(ref.mediaType))
	);
}

async function readStream(
	port: SourceResolutionPort,
	request: SourceResolutionInput,
	ctx: CdContext,
	bound: SourceResolutionBindings,
	size: number,
): Promise<Outcome<Uint8Array>> {
	const opened = await port.stream(request, ctx);
	if (!opened.ok) return refused(opened);
	const { body, origin } = opened.value;
	const reader = body.getReader();
	const { signal } = request;
	const close = () => {
		void reader.cancel().catch(() => {});
	};
	signal.addEventListener("abort", close, { once: true });
	try {
		if (!bound.allowsOrigin(origin, request)) return reject("SOURCE_DENIED");
		if (signal.aborted) return reject("SOURCE_CANCELLED");
		const data = new Uint8Array(size);
		let offset = 0;
		for (;;) {
			const chunk = await reader.read();
			if (signal.aborted) return reject("SOURCE_CANCELLED");
			if (chunk.done) break;
			if (
				!(chunk.value instanceof Uint8Array) ||
				chunk.value.byteLength > size - offset
			)
				return reject("INTEGRITY_MISMATCH");
			data.set(chunk.value, offset);
			offset += chunk.value.byteLength;
		}
		return offset === size
			? { ok: true, value: data }
			: reject("INTEGRITY_MISMATCH");
	} finally {
		signal.removeEventListener("abort", close);
		close();
		reader.releaseLock();
	}
}

export async function resolveSourceArtifact(
	driver: SubscriptionDriver,
	input: SourceResolutionInput,
	context: CdContext,
	bound: SourceResolutionBindings,
): Promise<Outcome<SourceResolutionResult>> {
	const port = driver.resolution;
	if (!port) return reject("SOURCE_UNSUPPORTED");
	if (!inScope(driver, input, context, bound)) return reject("SOURCE_DENIED");
	const signal = context.signal
		? AbortSignal.any([input.signal, context.signal])
		: input.signal;
	const ctx = Object.freeze({
		...context,
		principal: Object.freeze({ ...context.principal }),
		signal,
	});
	const request = Object.freeze({
		source: input.source,
		subscription: Object.freeze(
			clone(SubscriptionRecordSchema, input.subscription),
		),
		artifact: Object.freeze(
			clone(DiscoveredArtifactRecordSchema, input.artifact),
		),
		signal,
	});
	const ref = request.artifact.artifact;
	if (!ref || !safeMetadata(ref) || !isDigest(ref.digest))
		return reject("INTEGRITY_MISMATCH");
	const digest = ref.digest;
	if (ref.sizeBytes < 0n || ref.sizeBytes > BigInt(MAX_BYTES))
		return reject("LIMIT_EXCEEDED");
	Object.freeze(ref);
	const origin = sha256Digest(
		canonical([
			ctx.tenant,
			request.source,
			request.subscription.name,
			request.subscription.kind,
			request.subscription.locator,
			ref.coordinate,
			digest,
			ref.sizeBytes.toString(),
		]),
	);
	async function authority() {
		if (signal.aborted) return reject("SOURCE_CANCELLED");
		const approved = await bound.authorize(request, ctx).catch(() => false);
		if (signal.aborted) return reject("SOURCE_CANCELLED");
		if (approved !== true) return reject("SOURCE_DENIED");
		return undefined;
	}
	try {
		const denied = await authority();
		if (denied) return denied;
		const found = await port.lookup(request, ctx);
		if (!found.ok) return refused(found);
		if (!contentIdentity(ref, found.value)) return reject("INTEGRITY_MISMATCH");
		signal.throwIfAborted();
		const proofs = await port.evidence?.(request, ctx);
		if (proofs && !proofs.ok) return refused(proofs);
		const evidence = [...new Set(proofs?.value ?? [])].sort();
		if (evidence.some((value) => !isDigest(value)))
			return reject("INTEGRITY_MISMATCH");
		const unauthorized = await authority();
		if (unauthorized) return unauthorized;
		const { artifacts } = bound;
		const cached = await artifacts.get(digest);
		const size = Number(ref.sizeBytes);
		const beforeFetch = await authority();
		if (beforeFetch) return beforeFetch;
		const content =
			cached === undefined
				? await readStream(port, request, ctx, bound, size)
				: ({ ok: true, value: cached } as const);
		if (!content.ok) return content;
		if (
			content.value.byteLength !== size ||
			sha256Digest(content.value) !== digest
		)
			return reject("INTEGRITY_MISMATCH");
		const revoked = await authority();
		if (revoked) return revoked;
		const mediaType = ref.mediaType || "application/octet-stream";
		const coordinate = storeCoordinate(artifacts.backend, digest);
		const artifact =
			cached === undefined
				? await artifacts.put(
						content.value,
						{ name: ref.name, kind: ref.kind, mediaType },
						ctx,
					)
				: create(ArtifactRefSchema, {
						...ref,
						mediaType,
						ecosystem: "store",
						coordinate,
					});
		if (
			artifact.digest !== digest ||
			artifact.sizeBytes !== ref.sizeBytes ||
			artifact.coordinate !== coordinate ||
			artifact.mediaType !== mediaType ||
			artifact.name !== ref.name ||
			artifact.kind !== ref.kind ||
			artifact.ecosystem !== "store"
		)
			return reject("INTEGRITY_MISMATCH");
		if (cached === undefined) {
			const stored = await artifacts.get(digest);
			if (stored === undefined) return reject("SOURCE_PENDING");
			if (stored.byteLength !== size || sha256Digest(stored) !== digest)
				return reject("INTEGRITY_MISMATCH");
		}
		const stopped = await authority();
		if (stopped) return stopped;
		return { ok: true, value: { artifact, origin, evidence } };
	} catch (error) {
		if (signal.aborted) return reject("SOURCE_CANCELLED");
		if (error instanceof ArtifactStoreError) {
			if (
				error.code === ARTIFACT_REASON.corrupt ||
				error.code === ARTIFACT_REASON.digestMismatch
			)
				return reject("INTEGRITY_MISMATCH");
			if (error.code === ARTIFACT_REASON.tooLarge)
				return reject("LIMIT_EXCEEDED");
		}
		return reject("SOURCE_PENDING");
	}
}
