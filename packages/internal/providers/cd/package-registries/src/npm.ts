import { createHash } from "node:crypto";
import type {
	ArtifactRef,
	ArtifactStore,
	CdContext,
	Outcome,
} from "@hobo/cd-core";
import { httpsBase } from "@hobo/cd-core/artifacts";
import { parseSemver } from "@hobo/cd-core/sources";
import {
	bodyBytes,
	fetchSource,
	field,
	refuse,
	SOURCE_HTTP_MAX_ARTIFACT_BYTES,
	SOURCE_REASON,
	text,
	upstreamInvalid,
} from "@hobo/cd-core/sources/driver";
import type { HttpTransport, JsonValue, TransportRequest } from "@hobo/core";

export type NpmContent = Readonly<{
	tenant: string;
	store: Pick<ArtifactStore, "put">;
	maxBytes?: number;
	readTarball?: (
		request: TransportRequest,
		signal: AbortSignal,
	) => Promise<Response>;
}>;

export function npmNameMatches(
	name: string,
	version: string,
	manifest: JsonValue,
): boolean {
	return (
		parseSemver(version) !== undefined &&
		(field(manifest, "name") === undefined ||
			field(manifest, "name") === name) &&
		(field(manifest, "version") === undefined ||
			field(manifest, "version") === version)
	);
}

function cancelled() {
	return refuse(
		SOURCE_REASON.unreachable,
		"npm retrieval cancelled",
		"retry the pinned version",
	);
}

async function streamBytes(
	response: Response,
	limit: number,
	signal: AbortSignal,
): Promise<Outcome<Uint8Array>> {
	const tooLarge = () =>
		upstreamInvalid("npm", `tarball exceeds ${limit} bytes`);
	const reader = response.body?.getReader();
	if (!reader) return upstreamInvalid("npm", "tarball body is absent");
	const cancel = () => {
		void reader.cancel().catch(() => {});
	};
	signal.addEventListener("abort", cancel, { once: true });
	try {
		if (signal.aborted) return cancelled();
		const size = Number(response.headers.get("content-length"));
		if (size > limit) return tooLarge();
		let bytes = new Uint8Array();
		let length = 0;
		for (;;) {
			const chunk = await reader.read();
			if (signal.aborted) return cancelled();
			if (chunk.done) break;
			const end = length + chunk.value.byteLength;
			if (end > limit) return tooLarge();
			if (end > bytes.length) {
				const larger = new Uint8Array(
					Math.min(limit, Math.max(end, bytes.length * 2)),
				);
				larger.set(bytes);
				bytes = larger;
			}
			bytes.set(chunk.value, length);
			length = end;
		}
		return { ok: true, value: bytes.subarray(0, length) };
	} finally {
		signal.removeEventListener("abort", cancel);
		cancel();
		reader.releaseLock();
	}
}

export async function npmTarball(
	base: string,
	manifest: JsonValue,
	http: HttpTransport,
	headers: Readonly<Record<string, string>>,
	ctx: CdContext,
	signal: AbortSignal,
	content: NpmContent | undefined,
): Promise<Outcome<Uint8Array>> {
	const dist = field(manifest, "dist");
	const tarball = httpsBase(text(dist, "tarball") ?? "");
	if (
		!tarball?.startsWith(`${base}/`) ||
		/%(?:25|2f|5c)/iu.test(new URL(tarball).pathname)
	)
		return upstreamInvalid(
			base,
			"tarball URL is outside the configured registry",
		);
	const integrity = text(dist, "integrity")
		?.trim()
		.split(/\s+/)
		.filter((entry) => entry.startsWith("sha512-"));
	const expected = integrity?.[0];
	if (
		!expected ||
		integrity?.length !== 1 ||
		!/^sha512-[a-zA-Z0-9+/]{86}==$/.test(expected)
	)
		return upstreamInvalid(base, "npm requires SHA-512 dist.integrity");
	const limit = Math.min(
		content?.maxBytes ?? SOURCE_HTTP_MAX_ARTIFACT_BYTES,
		SOURCE_HTTP_MAX_ARTIFACT_BYTES,
	);
	if (!Number.isSafeInteger(limit) || limit < 1)
		return refuse(
			SOURCE_REASON.invalid,
			"invalid npm byte limit",
			"configure a positive integer byte limit",
		);
	if (signal.aborted) return cancelled();
	let stream: Outcome<Uint8Array> | undefined;
	const request: HttpTransport = async (req) => {
		try {
			if (!content?.readTarball) return await http(req);
			const deadline = AbortSignal.any([
				signal,
				AbortSignal.timeout(req.timeoutMs),
			]);
			const response = await content.readTarball(req, deadline);
			if (response.redirected || response.status !== 200) {
				await response.body?.cancel();
				if (response.redirected) throw new Error("npm redirect refused");
			} else {
				stream = await streamBytes(response, req.maxResponseBytes, deadline);
			}
			return {
				status: response.status,
				headers: Object.fromEntries(response.headers),
				body: "",
			};
		} catch {
			throw new Error("tarball request failed");
		}
	};
	const fetched = await fetchSource(
		request,
		{
			url: tarball,
			headers: { ...headers, accept: "application/octet-stream" },
			maxResponseBytes: limit,
		},
		ctx.now(),
	);
	if (!fetched.ok) return fetched;
	if (signal.aborted) return cancelled();
	if (fetched.value.status !== 200)
		return upstreamInvalid(base, "expected a complete tarball response");
	if (fetched.value.body.length > limit)
		return upstreamInvalid(base, `tarball exceeds ${limit} bytes`);
	const bytes = stream ?? bodyBytes(fetched.value, base);
	if (!bytes.ok) return bytes;
	if (
		!bytes.value.length ||
		`sha512-${createHash("sha512").update(bytes.value).digest("base64")}` !==
			expected
	)
		return upstreamInvalid(
			base,
			"package bytes do not match the registry's integrity value",
		);
	return bytes;
}

export async function retainNpm(
	content: NpmContent,
	bytes: Uint8Array,
	artifact: ArtifactRef,
	ctx: CdContext,
	signal: AbortSignal,
): Promise<Outcome<ArtifactRef>> {
	if (signal.aborted) return cancelled();
	try {
		const stored = await content.store.put(
			bytes,
			{
				name: artifact.name,
				kind: artifact.kind,
				mediaType: artifact.mediaType,
			},
			{ ...ctx, signal },
		);
		if (
			stored.digest !== artifact.digest ||
			stored.sizeBytes !== BigInt(bytes.byteLength)
		)
			return upstreamInvalid(
				"npm",
				"store receipt does not match verified package bytes",
			);
		return { ok: true, value: artifact };
	} catch {
		return refuse(
			SOURCE_REASON.unreachable,
			"verified npm content could not be retained",
			"check storage availability and retry the pinned version",
		);
	}
}
