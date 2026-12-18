import type { JsonValue } from "@bufbuild/protobuf";
import type { JsonObject } from "@hobo/core";
import { ArtifactKind } from "../_generated/cd_pb.js";
import { checkEntry } from "../_generated/cue/release/parse.js";
import {
	decodeBase64,
	parseDigest,
	sha256Digest,
} from "../artifacts/digest.js";
import { isNumber, isText, isWireObject } from "../feed/json.js";
import {
	RELEASE_CHUNK_BYTES,
	RELEASE_FILE_BYTES,
	type ReleaseFile,
	type ReleaseRange,
} from "../feed/release-content.js";
import { FEED_ROUTES } from "../feed/wire.js";
import type { ArtifactStore, CdContext, Digest, Outcome } from "../ports.js";
import { agentRefusal } from "./errors.js";

export type ReleaseCapability = Readonly<{
	capability: string;
	expiresAt: number;
}>;
export interface ReleaseContentTransport {
	requestRange(range: ReleaseRange): Promise<Outcome<ReleaseCapability>>;
	readRange(
		range: ReleaseRange,
		grant: ReleaseCapability,
	): Promise<Outcome<Uint8Array>>;
}
export type ReleaseSelection = Readonly<{
	campId: string;
	setId: string;
	releaseId: Digest;
	files: readonly ReleaseFile[];
}>;

function invalid() {
	return agentRefusal(
		"response-invalid",
		"Release content is unavailable or failed verification.",
	);
}

export function releaseContentTransport(
	call: (
		method: "POST",
		path: string,
		body: JsonObject,
	) => Promise<Outcome<JsonValue>>,
): ReleaseContentTransport {
	return {
		async requestRange(range) {
			const result = await call("POST", FEED_ROUTES.contentGrant, { ...range });
			if (!result.ok) return result;
			const value = result.value;
			if (
				!isWireObject(value) ||
				!isText(value.capability) ||
				!/^[a-f0-9]{64}$/u.test(value.capability) ||
				!isNumber(value.expiresAt)
			)
				return invalid();
			return {
				ok: true,
				value: { capability: value.capability, expiresAt: value.expiresAt },
			};
		},
		async readRange(range, grant) {
			const result = await call("POST", FEED_ROUTES.contentRead, {
				...range,
				...grant,
			});
			if (!result.ok) return result;
			const value = result.value;
			if (
				!isWireObject(value) ||
				value.offset !== range.offset ||
				!isText(value.content) ||
				value.content.length > 4 * Math.ceil(range.length / 3)
			)
				return invalid();
			const bytes = decodeBase64(value.content);
			if (!bytes || bytes.byteLength !== range.length) return invalid();
			return { ok: true, value: bytes };
		},
	};
}

export async function stageReleaseContent(
	transport: ReleaseContentTransport,
	store: Pick<ArtifactStore, "put" | "get">,
	selection: ReleaseSelection,
	ctx: CdContext,
): Promise<Outcome<ReadonlyMap<string, Digest>>> {
	const { files, campId, setId, releaseId } = structuredClone(selection);
	if (
		!ctx.tenant ||
		!files.length ||
		files.length > 254 ||
		!parseDigest(releaseId)
	)
		return invalid();
	const paths = new Set(files.map((f) => f.path.toLowerCase()));
	if (paths.size !== files.length) return invalid();
	let remaining = 256 * 1024 * 1024;
	for (const { path, digest, size } of files) {
		if (
			!checkEntry(path).ok ||
			!parseDigest(digest) ||
			!Number.isSafeInteger(size) ||
			size < 0 ||
			size > RELEASE_FILE_BYTES ||
			size > remaining ||
			path
				.toLowerCase()
				.split("/")
				.some(
					(_, index, parts) =>
						index > 0 && paths.has(parts.slice(0, index).join("/")),
				)
		)
			return invalid();
		remaining -= size;
	}
	const verified = new Map<Digest, Uint8Array>();
	const selected = new Map<string, Digest>();
	let retries = 10;
	for (const { path, digest, size } of files) {
		const bytes = new Uint8Array(size);
		let offset = 0;
		for (;;) {
			ctx.signal?.throwIfAborted();
			const length = Math.min(RELEASE_CHUNK_BYTES, size - offset);
			const range = {
				tenant: ctx.tenant,
				campId,
				setId,
				releaseId,
				path,
				digest,
				size,
				offset,
				length,
			};
			const approval = await transport.requestRange(range);
			const result = approval.ok
				? await transport.readRange(range, approval.value)
				: approval;
			if (!result.ok) {
				if (result.reasons[0]?.code === "station-unavailable" && retries > 0) {
					retries--;
					continue;
				}
				return result;
			}
			if (result.value.byteLength !== length) return invalid();
			bytes.set(result.value, offset);
			offset += length;
			if (offset === size) break;
		}
		if (sha256Digest(bytes) !== digest) return invalid();
		verified.set(digest, bytes);
		selected.set(path, digest);
	}
	for (const [digest, bytes] of verified) {
		ctx.signal?.throwIfAborted();
		const existing = await store.get(digest);
		if (existing && sha256Digest(existing) !== digest) return invalid();
		if (!existing) {
			const result = await store.put(
				bytes,
				{
					name: "release-content",
					kind: ArtifactKind.PACKAGE,
					mediaType: "application/octet-stream",
				},
				ctx,
			);
			const saved = await store.get(digest);
			if (result.digest !== digest || !saved || sha256Digest(saved) !== digest)
				return invalid();
		}
	}
	return { ok: true, value: selected };
}
