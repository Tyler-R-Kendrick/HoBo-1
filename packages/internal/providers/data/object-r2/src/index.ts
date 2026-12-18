import { type AwsCredentials, signAwsRequest } from "@hobo/aws-sigv4";
import { guardTransport, type HttpTransport } from "@hobo/core";

export type R2ObjectOptions = Readonly<{
	accountId: string;
	bucket: string;
	jurisdiction?: "eu" | "fedramp" | "us";
	resolveCredentials(): Promise<AwsCredentials>;
	transport: HttpTransport;
	now(): number;
	maxObjectBytes: number;
	timeoutMs?: number;
}>;

export type R2Object = Readonly<{ body: string; etag: string }>;
export type R2Condition =
	| Readonly<{ kind: "absent" }>
	| Readonly<{ kind: "match"; etag: string }>;

export class R2ObjectError extends Error {
	constructor(
		readonly reason: string,
		readonly status?: number,
	) {
		super(
			`Cloudflare R2 object operation failed (${reason}${status === undefined ? "" : `, HTTP ${status}`})`,
		);
		this.name = "R2ObjectError";
	}
}

function strongEtag(value: string | undefined): string {
	if (
		value === undefined ||
		value.length < 3 ||
		value.length > 256 ||
		!/^"[\x21\x23-\x7e]+"$/u.test(value)
	)
		throw new R2ObjectError("invalid-etag");
	return value;
}

function header(
	headers: Readonly<Record<string, string>>,
	name: string,
): string | undefined {
	return Object.entries(headers).find(
		([key]) => key.toLowerCase() === name,
	)?.[1];
}

export function createR2ObjectClient(options: R2ObjectOptions) {
	if (!/^[a-f0-9]{32}$/u.test(options.accountId))
		throw new R2ObjectError("invalid-account");
	if (!/^[a-z0-9][a-z0-9-]{1,61}[a-z0-9]$/u.test(options.bucket))
		throw new R2ObjectError("invalid-bucket");
	if (
		options.jurisdiction !== undefined &&
		!["eu", "fedramp", "us"].includes(options.jurisdiction)
	)
		throw new R2ObjectError("invalid-jurisdiction");
	if (
		!Number.isSafeInteger(options.maxObjectBytes) ||
		options.maxObjectBytes < 1024 ||
		options.maxObjectBytes > 8 * 1024 * 1024
	)
		throw new R2ObjectError("invalid-capacity");
	const timeoutMs = options.timeoutMs ?? 15_000;
	if (!Number.isSafeInteger(timeoutMs) || timeoutMs < 1 || timeoutMs > 30_000)
		throw new R2ObjectError("invalid-timeout");
	const host = `${options.accountId}${options.jurisdiction ? `.${options.jurisdiction}` : ""}.r2.cloudflarestorage.com`;
	const prefix = `/${options.bucket}/`;
	const maxObjectBytes = options.maxObjectBytes;
	const now = options.now;
	const resolveCredentials = options.resolveCredentials;
	const transport = guardTransport(options.transport, {
		allowedHosts: [host],
		allowedPathPrefixes: [prefix],
		maxTimeoutMs: timeoutMs,
		maxResponseBytes: maxObjectBytes,
	});

	function urlFor(key: string): string {
		if (
			key.length < 1 ||
			key.length > 950 ||
			!/^[A-Za-z0-9_-]+(?:\/[A-Za-z0-9_-]+)*$/u.test(key)
		)
			throw new R2ObjectError("invalid-object-key");
		return `https://${host}${prefix}${key}`;
	}
	async function request(
		method: "GET" | "PUT",
		key: string,
		body?: string,
		condition?: R2Condition,
	) {
		const url = urlFor(key);
		if (body !== undefined && Buffer.byteLength(body, "utf8") > maxObjectBytes)
			throw new R2ObjectError("object-too-large");
		const at = now();
		if (!Number.isSafeInteger(at) || at < 0)
			throw new R2ObjectError("invalid-clock");
		let credentials: AwsCredentials;
		try {
			credentials = await resolveCredentials();
		} catch {
			throw new R2ObjectError("credential-unavailable");
		}
		const conditional =
			condition?.kind === "absent"
				? { "if-none-match": "*" }
				: condition?.kind === "match"
					? { "if-match": strongEtag(condition.etag) }
					: {};
		const signed = signAwsRequest({
			method,
			url,
			...(body === undefined ? undefined : { body }),
			region: "auto",
			service: "s3",
			credentials,
			now: new Date(at),
			headers: {
				...conditional,
				...(body === undefined
					? undefined
					: { "content-type": "application/json" }),
			},
		});
		try {
			return await transport({
				method,
				url,
				headers: signed.headers,
				...(body === undefined ? undefined : { body }),
				timeoutMs,
				maxResponseBytes: maxObjectBytes,
			});
		} catch {
			throw new R2ObjectError(
				method === "PUT" ? "write-outcome-unknown" : "read-unavailable",
			);
		}
	}
	return Object.freeze({
		async get(key: string): Promise<R2Object | undefined> {
			const result = await request("GET", key);
			if (result.status === 404) return undefined;
			if (result.status !== 200)
				throw new R2ObjectError("read-rejected", result.status);
			return {
				body: result.body,
				etag: strongEtag(header(result.headers, "etag")),
			};
		},
		async put(
			key: string,
			body: string,
			condition: R2Condition,
		): Promise<{ applied: boolean; etag?: string }> {
			if (
				!condition ||
				(condition.kind !== "absent" && condition.kind !== "match")
			)
				throw new R2ObjectError("condition-required");
			const result = await request("PUT", key, body, condition);
			if (result.status === 412) return { applied: false };
			if (result.status !== 200)
				throw new R2ObjectError("write-outcome-unknown", result.status);
			const etag = header(result.headers, "etag");
			try {
				return { applied: true, etag: strongEtag(etag) };
			} catch {
				return { applied: true };
			}
		},
	});
}
