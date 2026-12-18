import type {
	HttpTransport,
	TransportMethod,
	TransportResponse,
} from "@hobo/core";
import { CD_DEFAULTS } from "../events.js";
import type { CredentialResolver, Outcome } from "../ports.js";
import { latin1Bytes } from "./json.js";
import { rateLimited, refuse, SOURCE_REASON } from "./reasons.js";

export const SOURCE_HTTP_TIMEOUT_MS = 30_000;
export const SOURCE_HTTP_MAX_BYTES = 8 * 1024 * 1024;
export const SOURCE_HTTP_MAX_ARTIFACT_BYTES = 256 * 1024 * 1024;

export type SourceRequest = Readonly<{
	method?: TransportMethod;
	url: string;
	headers?: Readonly<Record<string, string>>;
	body?: string;
	maxResponseBytes?: number;
	accept?: readonly number[];
}>;

export function header(
	response: TransportResponse,
	name: string,
): string | undefined {
	const wanted = name.toLowerCase();
	for (const [key, value] of Object.entries(response.headers)) {
		if (key.toLowerCase() === wanted) return value;
	}
	return undefined;
}

export function retryAfter(response: TransportResponse, nowMs: number): number {
	return Math.min(
		CD_DEFAULTS.sourceBackoffMaxMs,
		requestedRetryAfter(response, nowMs),
	);
}

function requestedRetryAfter(
	response: TransportResponse,
	nowMs: number,
): number {
	const value = header(response, "retry-after");
	if (value !== undefined) {
		if (/^\d+$/.test(value.trim())) return Number(value.trim()) * 1000;
		const at = Date.parse(value);
		if (!Number.isNaN(at)) return Math.max(0, at - nowMs);
	}
	const reset = header(response, "x-ratelimit-reset");
	if (reset !== undefined && /^\d+$/.test(reset.trim())) {
		return Math.max(0, Number(reset.trim()) * 1000 - nowMs);
	}
	return 0;
}

function isRateLimit(response: TransportResponse): boolean {
	if (response.status === 429) return true;
	if (response.status === 503 && header(response, "retry-after") !== undefined)
		return true;
	return (
		response.status === 403 && header(response, "x-ratelimit-remaining") === "0"
	);
}

/** Strip query and userinfo before a URL lands in a reason (records are secret-free). */
export function redactUrl(url: string): string {
	try {
		const parsed = new URL(url);
		return `${parsed.protocol}//${parsed.host}${parsed.pathname}`;
	} catch {
		return "<invalid url>";
	}
}

export async function fetchSource(
	http: HttpTransport,
	request: SourceRequest,
	nowMs: number,
): Promise<Outcome<TransportResponse>> {
	const where = redactUrl(request.url);
	if (!request.url.startsWith("https://")) {
		return refuse(
			SOURCE_REASON.invalid,
			`${where} is not an https URL`,
			"sources read over HTTPS only; fix the subscription locator",
			where,
		);
	}
	let response: TransportResponse;
	try {
		const outbound = {
			method: request.method ?? "GET",
			url: request.url,
			headers: request.headers ?? {},
			timeoutMs: SOURCE_HTTP_TIMEOUT_MS,
			maxResponseBytes: request.maxResponseBytes ?? SOURCE_HTTP_MAX_BYTES,
		};
		response = await http(
			request.body === undefined
				? outbound
				: { ...outbound, body: request.body },
		);
	} catch {
		return refuse(
			SOURCE_REASON.unreachable,
			`${where} could not be read`,
			"check network reachability and the host allowlist; the source retries with backoff",
			where,
		);
	}
	if (request.accept?.includes(response.status))
		return { ok: true, value: response };
	if (isRateLimit(response))
		return rateLimited(where, retryAfter(response, nowMs));
	if (response.status >= 200 && response.status < 300)
		return { ok: true, value: response };
	if (response.status === 401 || response.status === 403) {
		return refuse(
			SOURCE_REASON.authFailed,
			`${where} refused the read (${response.status})`,
			"set or rotate the subscription credentialRef; check the credential's scope",
			where,
		);
	}
	if (response.status === 404) {
		return refuse(
			SOURCE_REASON.notFound,
			`${where} does not exist (404)`,
			"fix the subscription locator, or grant the credential read access",
			where,
		);
	}
	return refuse(
		SOURCE_REASON.unreachable,
		`${where} answered ${response.status}`,
		"the source retries with backoff; check the upstream service status",
		where,
	);
}

export function bodyBytes(
	response: TransportResponse,
	where: string,
): Outcome<Uint8Array> {
	const bytes = latin1Bytes(response.body);
	if (bytes) return { ok: true, value: bytes };
	return refuse(
		SOURCE_REASON.transportNotBinarySafe,
		`${where} returned a body that is not byte-transparent`,
		"configure the HttpTransport to return binary bodies as latin1 (one char per byte)",
		where,
	);
}

/** Scope string a source passes to CredentialResolver.resolve. */
// public-contract: credential scope sources request from CredentialResolver; operators grant it by name.
export const SOURCE_CREDENTIAL_SCOPE = "cd:source:read";

/**
 * Authorization headers for a subscription's credentialRef. The resolved
 * secret lives only in the returned headers for one discovery; it is never
 * logged, recorded or returned in a reason.
 */
export async function credentialHeaders(
	credentials: CredentialResolver | undefined,
	ref: string,
): Promise<Outcome<Readonly<Record<string, string>>>> {
	if (ref === "") return { ok: true, value: {} };
	if (!credentials) {
		return refuse(
			SOURCE_REASON.authFailed,
			`credentialRef ${ref} cannot be resolved: no CredentialResolver is configured`,
			"compose createSubscriptionDrivers with a CredentialResolver",
			ref,
		);
	}
	let secret: Readonly<Record<string, string>>;
	try {
		secret = await credentials.resolve(ref, SOURCE_CREDENTIAL_SCOPE);
	} catch {
		return refuse(
			SOURCE_REASON.authFailed,
			`credentialRef ${ref} could not be resolved`,
			"create the credential where the source runs, or fix the reference",
			ref,
		);
	}
	if (secret.token !== undefined)
		return { ok: true, value: { authorization: `Bearer ${secret.token}` } };
	if (secret.username !== undefined && secret.password !== undefined) {
		const basic = Buffer.from(`${secret.username}:${secret.password}`).toString(
			"base64",
		);
		return { ok: true, value: { authorization: `Basic ${basic}` } };
	}
	return refuse(
		SOURCE_REASON.authFailed,
		`credentialRef ${ref} resolved without a token or username/password`,
		"store the credential as {token} or {username, password}",
		ref,
	);
}

export function upstreamInvalid(where: string, message: string) {
	return refuse(
		SOURCE_REASON.upstreamInvalid,
		`${where}: ${message}`,
		"the upstream answered an unexpected document; check the locator points at the right service",
		where,
	);
}
