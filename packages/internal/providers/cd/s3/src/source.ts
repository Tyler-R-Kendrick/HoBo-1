import type { CredentialResolver, Digest } from "@hobo/cd-core";
import { parseStationOrigin } from "@hobo/cd-core/agent";
import {
	ARTIFACT_REASON,
	type ArtifactReasonCode,
	ArtifactStoreError,
	parseDigest,
	sha256Digest,
} from "@hobo/cd-core/artifacts";
import { assertAllowedEndpoint } from "@hobo/core";
import { checkS3StoreLocation } from "./_generated/cue/s3/parse.js";
import { type S3Config, signS3Request, xmlValues } from "./backend.js";
import { credentialsFrom, rfc3986 } from "./request.js";

const MAX_SOURCE_BYTES = 512 * 1024 * 1024;
const MAX_LIST_BYTES = 4 * 1024 * 1024;
const MAX_PAGES = 100;

export type S3SourceLocation = Pick<
	S3Config,
	"endpoint" | "bucket" | "region" | "credentialRef"
> &
	Readonly<{
		account: string;
		prefix: string;
	}>;

export type S3SourceSelection = Readonly<{
	key: string;
	versionId?: string;
	digest?: Digest;
}>;

export type S3SourceObject = S3SourceSelection &
	Readonly<{
		bytes: Uint8Array;
		sizeBytes: number;
		digest: Digest;
		mediaType: string;
	}>;

export type S3SourceDependencies = Readonly<{
	now: () => number;
	credentials: CredentialResolver;
	authorize: (
		location: S3SourceLocation,
		signal: AbortSignal,
	) => Promise<boolean>;
	fetch: typeof globalThis.fetch;
	maxObjectBytes?: number;
	unversioned?: Readonly<{
		verifySignedDigest: (
			location: S3SourceLocation,
			key: string,
			digest: Digest,
			signal: AbortSignal,
		) => Promise<boolean>;
		retain: (object: S3SourceObject, signal: AbortSignal) => Promise<Digest>;
	}>;
}>;

function refusal(code: ArtifactReasonCode, detail: string) {
	return new ArtifactStoreError(
		code,
		detail,
		"Check the source grant, exact version, signed digest and retention policy before retrying.",
	);
}

function checkKey(key: string, prefix: string) {
	if (
		!key.startsWith(prefix) ||
		key === prefix ||
		Buffer.byteLength(key) > 240 ||
		/[\\%?#:\p{Cc}\p{Cs}]/u.test(key) ||
		key.split("/").some((part) => !part || part === "." || part === "..")
	)
		throw refusal(
			ARTIFACT_REASON.coordinateInvalid,
			"Expected a safe key within the approved prefix.",
		);
}

function sourceEndpoint(location: S3SourceLocation) {
	const { endpoint, bucket, region, credentialRef, prefix, account } = location;
	if (
		!checkS3StoreLocation({
			endpoint,
			bucket,
			region,
			credential_ref: credentialRef,
		}).ok ||
		!/^owner:\/\/[A-Z][A-Z0-9_]{0,63}$/u.test(credentialRef) ||
		!/^\d{12}$/u.test(account) ||
		!prefix.endsWith("/")
	)
		throw refusal(ARTIFACT_REASON.configInvalid, "Invalid S3 source binding.");
	checkKey(prefix.slice(0, -1), "");
	try {
		return parseStationOrigin(endpoint);
	} catch {
		throw refusal(
			ARTIFACT_REASON.configInvalid,
			"Expected an approved HTTPS S3 origin.",
		);
	}
}

function cancelResponse(response: Response) {
	void response.body?.cancel().catch(() => {});
}

function checkResponse(
	response: Response,
	url: string,
	location: S3SourceLocation,
) {
	const owner = response.headers.get("x-amz-bucket-owner");
	if (
		response.redirected ||
		(response.url && response.url !== url) ||
		(owner !== null && owner !== location.account)
	)
		throw refusal(
			ARTIFACT_REASON.backendRejected,
			"The S3 source binding changed.",
		);
	if (response.status === 404)
		throw refusal(
			ARTIFACT_REASON.missing,
			"The selected S3 key or version is unavailable.",
		);
	if (response.status === 429 || response.status >= 500)
		throw refusal(
			ARTIFACT_REASON.backendUnavailable,
			"The S3 source is temporarily unavailable.",
		);
	if (
		response.status !== 200 ||
		response.headers.has("content-range") ||
		(response.headers.get("content-encoding") ?? "identity") !== "identity"
	)
		throw refusal(
			ARTIFACT_REASON.backendRejected,
			"Expected an unmodified, complete S3 response.",
		);
}

async function bodyBytes(
	response: Response,
	limit: number,
	signal: AbortSignal,
) {
	const length = response.headers.get("content-length");
	const declared = length === null ? undefined : Number(length);
	if (
		declared !== undefined &&
		(!Number.isSafeInteger(declared) ||
			declared < 0 ||
			!/^\d+$/u.test(length ?? ""))
	)
		throw refusal(ARTIFACT_REASON.sizeMismatch, "Invalid S3 content length.");
	const tooLarge = () =>
		refusal(ARTIFACT_REASON.tooLarge, `S3 response exceeds ${limit} bytes.`);
	if (declared !== undefined && declared > limit) throw tooLarge();
	const reader = response.body?.getReader();
	if (!reader) throw refusal(ARTIFACT_REASON.missing, "No S3 response body.");
	const cancel = () => {
		void reader.cancel().catch(() => {});
	};
	let bytes = new Uint8Array(Math.min(declared ?? limit, 65536));
	let size = 0;
	signal.addEventListener("abort", cancel, { once: true });
	try {
		for (;;) {
			signal.throwIfAborted();
			const next = await reader.read();
			signal.throwIfAborted();
			if (next.done) break;
			const end = size + next.value.length;
			if (end > limit) throw tooLarge();
			if (declared !== undefined && end > declared)
				throw refusal(
					ARTIFACT_REASON.sizeMismatch,
					"S3 response exceeds its declared size.",
				);
			if (end > bytes.length) {
				const grown = new Uint8Array(
					Math.min(limit, Math.max(end, bytes.length * 2)),
				);
				grown.set(bytes);
				bytes = grown;
			}
			bytes.set(next.value, size);
			size = end;
		}
	} catch (error) {
		cancel();
		throw error;
	} finally {
		signal.removeEventListener("abort", cancel);
		reader.releaseLock();
	}
	if (declared !== undefined && declared !== size)
		throw refusal(
			ARTIFACT_REASON.sizeMismatch,
			"S3 response length does not match its declared size.",
		);
	return bytes.subarray(0, size);
}

export function createS3SourceReader(
	binding: S3SourceLocation,
	deps: S3SourceDependencies,
) {
	const location = Object.freeze({ ...binding });
	const { account, bucket, region, prefix, credentialRef } = location;
	const endpoint = sourceEndpoint(location);
	const limit = deps.maxObjectBytes ?? MAX_SOURCE_BYTES;
	if (!Number.isSafeInteger(limit) || limit <= 0 || limit > MAX_SOURCE_BYTES)
		throw refusal(
			ARTIFACT_REASON.configInvalid,
			"Invalid S3 object size limit.",
		);
	const scope = `source:s3:${account}:${endpoint.origin}/${bucket}/${prefix}`;
	async function get(
		path: string,
		query: string,
		maxBytes: number,
		caller: AbortSignal,
	) {
		const signal = AbortSignal.any([caller, AbortSignal.timeout(120000)]);
		const url = assertAllowedEndpoint(
			`${endpoint.origin}/${bucket}${path}${query}`,
			{
				allowedHosts: [endpoint.host],
				allowedPorts: [endpoint.port],
				allowedPathPrefixes: [`/${bucket}`],
				maxTimeoutMs: 120000,
				maxResponseBytes: maxBytes,
			},
		).href;
		signal.throwIfAborted();
		if (!(await deps.authorize(location, signal).catch(() => false)))
			throw refusal(
				ARTIFACT_REASON.backendRejected,
				"S3 source access denied.",
			);
		const credentials = await deps.credentials
			.resolve(credentialRef, scope)
			.then(credentialsFrom)
			.catch(() => undefined);
		if (!credentials)
			throw refusal(
				ARTIFACT_REASON.credentialUnavailable,
				"S3 source credential unavailable.",
			);
		const signed = signS3Request({
			method: "GET",
			url,
			region,
			credentials,
			now: new Date(deps.now()),
			headers: { "x-amz-expected-bucket-owner": account },
		});
		const { host: _host, ...headers } = signed.headers;
		let response: Response | undefined;
		try {
			signal.throwIfAborted();
			response = await deps.fetch(url, {
				method: "GET",
				headers: { ...headers, "accept-encoding": "identity" },
				redirect: "manual",
				signal,
			});
			checkResponse(response, url, location);
			const bytes = await bodyBytes(response, maxBytes, signal);
			return { bytes, headers: response.headers };
		} catch (error) {
			if (response) cancelResponse(response);
			if (caller.aborted)
				throw new DOMException("S3 read cancelled.", "AbortError");
			if (error instanceof ArtifactStoreError) throw error;
			throw refusal(
				ARTIFACT_REASON.backendUnavailable,
				"S3 read did not complete.",
			);
		}
	}

	async function read(
		selection: S3SourceSelection,
		signal: AbortSignal,
	): Promise<S3SourceObject> {
		if (
			Object.keys(selection).some(
				(name) => !["key", "versionId", "digest"].includes(name),
			)
		)
			throw refusal(
				ARTIFACT_REASON.coordinateInvalid,
				"Unexpected S3 selection field.",
			);
		const { key, versionId, digest: expected } = selection;
		checkKey(key, prefix);
		if (
			versionId !== undefined &&
			(!/^[!-~]{1,1024}$/u.test(versionId) || versionId === "null")
		)
			throw refusal(
				ARTIFACT_REASON.coordinateInvalid,
				"Expected a non-null S3 version.",
			);
		if (expected !== undefined && !parseDigest(expected))
			throw refusal(
				ARTIFACT_REASON.digestInvalid,
				"Expected a SHA-256 digest.",
			);
		const policy = deps.unversioned;
		if (
			versionId === undefined &&
			(!expected ||
				!policy ||
				!(await policy
					.verifySignedDigest(location, key, expected, signal)
					.catch(() => false)))
		)
			throw refusal(
				ARTIFACT_REASON.unverifiable,
				"Unversioned S3 inputs require a signed digest and retention.",
			);
		const query =
			versionId === undefined ? "" : `?versionId=${rfc3986(versionId)}`;
		const { bytes, headers } = await get(
			`/${key.split("/").map(rfc3986).join("/")}`,
			query,
			limit,
			signal,
		);
		const observed = headers.get("x-amz-version-id") ?? "null";
		if (observed !== (versionId ?? "null"))
			throw refusal(
				ARTIFACT_REASON.digestMismatch,
				"S3 version does not match the selected version.",
			);
		const digest = sha256Digest(bytes);
		if (expected !== undefined && digest !== expected)
			throw refusal(
				ARTIFACT_REASON.digestMismatch,
				"S3 bytes do not match the selected SHA-256.",
			);
		const type = headers.get("content-type")?.split(";")[0]?.trim();
		const mediaType =
			type && /^[a-z0-9.+_-]{1,127}\/[a-z0-9.+_-]{1,127}$/iu.test(type)
				? type
				: "application/octet-stream";
		const result = {
			key,
			bytes,
			digest,
			mediaType,
			sizeBytes: bytes.byteLength,
		};
		if (versionId === undefined && policy) {
			const kept = await policy.retain(result, signal).catch(() => undefined);
			if (!kept)
				throw refusal(
					ARTIFACT_REASON.backendUnavailable,
					"Verified S3 input retention failed.",
				);
			if (kept !== digest)
				throw refusal(
					ARTIFACT_REASON.digestMismatch,
					"Retained bytes differ from the verified S3 input.",
				);
		}
		return versionId === undefined ? result : { ...result, versionId };
	}

	async function* keys(signal: AbortSignal) {
		const seen = new Set<string>();
		let query = `?list-type=2&prefix=${rfc3986(prefix)}`;
		for (;;) {
			const { bytes } = await get("", query, MAX_LIST_BYTES, signal);
			const xml = new TextDecoder().decode(bytes).trim();
			if (
				!/^(?:<\?xml[^>]*>\s*)?<ListBucketResult(?:\s[^>]*)?>/u.test(xml) ||
				!xml.endsWith("</ListBucketResult>") ||
				xml.includes("\uFFFD")
			)
				throw refusal(
					ARTIFACT_REASON.registryMalformed,
					"Malformed S3 listing.",
				);
			const truncated = xmlValues(xml, "IsTruncated");
			if (
				truncated.length !== 1 ||
				!["true", "false"].includes(truncated[0] ?? "")
			)
				throw refusal(
					ARTIFACT_REASON.registryMalformed,
					"Malformed S3 listing.",
				);
			for (const key of xmlValues(xml, "Key")) {
				if (key === prefix) continue;
				signal.throwIfAborted();
				checkKey(key, prefix);
				yield key;
			}
			if (truncated[0] === "false") return;
			const [token, extra] = xmlValues(xml, "NextContinuationToken");
			if (
				!token ||
				extra !== undefined ||
				token.length > 4096 ||
				seen.has(token) ||
				seen.size >= MAX_PAGES - 1
			)
				throw refusal(
					ARTIFACT_REASON.registryMalformed,
					"Unsafe S3 continuation token or page limit exceeded.",
				);
			seen.add(token);
			query = `?list-type=2&prefix=${rfc3986(prefix)}&continuation-token=${rfc3986(token)}`;
		}
	}
	return Object.freeze({ read, keys });
}
