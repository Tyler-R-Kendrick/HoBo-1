// public-contract: the closed HTTP method vocabulary a resolver may issue.
import { isJsonNumber, isJsonString, type JsonValue } from "../json.js";

export const TRANSPORT_METHODS = Object.freeze([
	"GET",
	"HEAD",
	"POST",
	"PUT",
	"PATCH",
	"DELETE",
] as const);
export type TransportMethod = (typeof TRANSPORT_METHODS)[number];

/** One outbound call. `timeoutMs` and `maxResponseBytes` are never optional:
 *  an unbounded provider call is an outage waiting for a slow origin. */
export interface TransportRequest {
	readonly method: TransportMethod;
	readonly url: string;
	readonly headers: Readonly<Record<string, string>>;
	readonly body?: string;
	readonly timeoutMs: number;
	readonly maxResponseBytes: number;
}

export interface TransportResponse {
	readonly status: number;
	readonly headers: Readonly<Record<string, string>>;
	readonly body: string;
}

/**
 * Implementations MUST NOT follow redirects and MUST abort at `timeoutMs`.
 * The guard re-checks both, but a transport that silently follows a 302 has
 * already sent the credentialed request to the redirect target.
 */
export type HttpTransport = (
	request: TransportRequest,
) => Promise<TransportResponse>;

/** What a guarded transport is allowed to reach. Exact hosts, no wildcards:
 *  a wildcard entry turns one compromised subdomain into every subdomain. */
export interface TransportGuardPolicy {
	readonly allowedHosts: readonly string[];
	readonly allowedPathPrefixes: readonly string[];
	readonly maxTimeoutMs: number;
	readonly maxResponseBytes: number;
	readonly allowedHostSuffixes?: readonly string[];
	/**
	 * Ports the policy admits, as strings, alongside the implicit default.
	 * Omitted means 443 only, which is what every SaaS provider wants and what
	 * this guard enforced before the field existed.
	 *
	 */
	readonly allowedPorts?: readonly string[];
	readonly allowedEncodedPaths?: readonly string[];
}

// public-contract: every refusal a guarded transport can report.
export const TRANSPORT_GUARD_ERROR_CODES = Object.freeze([
	"TRANSPORT_SCHEME_FORBIDDEN",
	"TRANSPORT_HOST_FORBIDDEN",
	"TRANSPORT_PATH_FORBIDDEN",
	"TRANSPORT_TIMEOUT_EXCEEDED",
	"TRANSPORT_BODY_TOO_LARGE",
	"TRANSPORT_REDIRECT_REFUSED",
] as const);
export type TransportGuardErrorCode =
	(typeof TRANSPORT_GUARD_ERROR_CODES)[number];

/** Refusal from the transport guard. Always carries a code so a caller can
 *  branch on the reason rather than matching on a message. */
export class TransportGuardError extends Error {
	readonly code: TransportGuardErrorCode;
	/**
	 * Structured context for the refusal, when there is any worth carrying.
	 *
	 * "Refused a redirect" is a much weaker diagnostic than "refused a redirect
	 * to mirror.example.com", and the second is what a human debugging a
	 * hijacked or misconfigured endpoint actually needs. Values here can be
	 * attacker-influenced — a `Location` header is chosen by the peer — so
	 * anything echoed in is length-bounded and stripped of control characters
	 * before it lands.
	 */
	readonly detail: Readonly<Record<string, string>>;

	constructor(
		code: TransportGuardErrorCode,
		message: string,
		detail: Readonly<Record<string, string>> = {},
	) {
		super(message);
		this.name = "TransportGuardError";
		this.code = code;
		this.detail = Object.freeze({ ...detail });
	}
}

/**
 * Bound a peer-supplied string before it is carried in an error.
 *
 * Control characters are dropped rather than escaped: this text reaches logs
 * and terminals, where a stray CR or ESC rewrites what the reader sees.
 */
function boundedPeerText(value: string, max = 120): string {
	let clean = "";
	for (const ch of value) {
		const code = ch.charCodeAt(0);
		if (code < 32 || code === 127) continue;
		clean += ch;
	}
	return clean.length > max ? `${clean.slice(0, max)}…` : clean;
}

/**
 * Wrap any transport so a bad config value cannot point it at an attacker
 * origin. The request headers on this path carry provider credentials.
 */
export function guardTransport(
	inner: HttpTransport,
	policy: TransportGuardPolicy,
): HttpTransport {
	return async (request: TransportRequest): Promise<TransportResponse> => {
		const url = assertAllowedEndpoint(request.url, policy);
		assertBoundedTimeout(request.timeoutMs, policy.maxTimeoutMs);
		const maxResponseBytes = assertBoundedResponseCap(
			request.maxResponseBytes,
			policy.maxResponseBytes,
		);

		const response = await inner({ ...request, url: url.toString() });

		assertNotRedirect(response);
		assertBoundedBody(response, maxResponseBytes);
		return response;
	};
}

/** Ports this policy admits. 443 is always in the set; the rest are declared. */
function allowedPorts(policy: TransportGuardPolicy): readonly string[] {
	const declared = policy.allowedPorts ?? [];
	return declared.includes("443") ? declared : ["443", ...declared];
}

/**
 * Parse an outbound URL against the policy. Returns the parsed URL so the
 * caller cannot accidentally reuse the unchecked string.
 *
 * Exported because every provider transport needs exactly this check and they
 * had each written their own. The copies drifted in the direction that matters:
 * none of them rejected percent-encoded path traversal, so a policy allowing
 * `/v9/projects/` also allowed `/v9/projects/%2e%2e/user/tokens`. One
 * implementation with one set of tests is the point.
 */
export function assertAllowedEndpoint(
	url: JsonValue,
	policy: TransportGuardPolicy,
): URL {
	if (!isJsonString(url) || url.trim().length === 0) {
		throw new TransportGuardError(
			"TRANSPORT_SCHEME_FORBIDDEN",
			"request url must be a non-empty https URL string",
		);
	}
	let parsed: URL;
	try {
		parsed = new URL(url);
	} catch {
		// An unparseable URL has no scheme this guard has verified, so it is
		// refused on the scheme rather than guessed at.
		throw new TransportGuardError(
			"TRANSPORT_SCHEME_FORBIDDEN",
			"request url is not a valid absolute URL",
		);
	}
	if (parsed.protocol !== "https:") {
		throw new TransportGuardError(
			"TRANSPORT_SCHEME_FORBIDDEN",
			`request url must use https, got ${parsed.protocol.replace(":", "")}`,
		);
	}
	if (parsed.username !== "" || parsed.password !== "") {
		throw new TransportGuardError(
			"TRANSPORT_HOST_FORBIDDEN",
			"request url must not embed userinfo: credentials belong in headers a host injected, and userinfo hides the real host from a casual read",
		);
	}
	// An empty port is the URL's way of saying 443, so it always passes; any
	// other port must be named by the policy. Naming it is the whole check —
	// the guard never infers a port from the host or repairs a mismatch.
	if (parsed.port !== "" && !allowedPorts(policy).includes(parsed.port)) {
		throw new TransportGuardError(
			"TRANSPORT_HOST_FORBIDDEN",
			`request url must use the default https port or one this policy allows (${allowedPorts(policy).join(", ")}), got ${parsed.port}`,
			{ port: parsed.port, allowed: allowedPorts(policy).join(",") },
		);
	}
	assertAllowedHost(parsed, policy);
	assertAllowedPath(parsed, policy);
	return parsed;
}

function assertUsableHostSuffixes(suffixes: readonly string[]): void {
	for (const suffix of suffixes) {
		const labels = suffix.split(".");
		const usable =
			labels.length >= 3 &&
			labels[0] === "" &&
			labels.slice(1).every((label) => label.length > 0);
		if (!usable) {
			throw new TransportGuardError(
				"TRANSPORT_HOST_FORBIDDEN",
				`policy allowedHostSuffixes entry ${JSON.stringify(suffix)} must start with "." and carry at least one further dot: "example.test" would also match evilexample.test, and ".com" would match the registry`,
			);
		}
	}
}

function isUnderParentDomain(host: string, suffix: string): boolean {
	if (!host.endsWith(suffix)) return false;
	const child = host.slice(0, host.length - suffix.length);
	return child.length > 0 && !child.endsWith(".");
}

function assertAllowedHost(parsed: URL, policy: TransportGuardPolicy): void {
	const suffixes = policy.allowedHostSuffixes ?? [];
	assertUsableHostSuffixes(suffixes);
	const host = parsed.hostname;
	if (policy.allowedHosts.includes(host)) return;
	if (suffixes.some((suffix) => isUnderParentDomain(host, suffix))) return;
	const exact = `host ${host} is not exactly one of the allowlisted provider hosts (${policy.allowedHosts.join(", ") || "none"})`;
	throw new TransportGuardError(
		"TRANSPORT_HOST_FORBIDDEN",
		suffixes.length === 0
			? exact
			: `${exact} and is not under an allowlisted parent domain (${suffixes.join(", ")})`,
	);
}

/**
 * True when a pathname percent-encodes a separator or dot segment.
 *
 */
export function encodesPathSeparator(pathname: string): boolean {
	return /%2e|%2f|%5c/iu.test(pathname);
}

function isAllowedEncodedPath(
	path: string,
	allowed: readonly string[] | undefined,
): boolean {
	if (!allowed?.includes(path) || /%(?:2e|5c|25)/iu.test(path)) return false;
	try {
		const decoded = decodeURIComponent(path);
		return (
			!decoded.includes("\\") &&
			!decoded.includes("%") &&
			!decoded.split("/").some((segment) => segment === "." || segment === "..")
		);
	} catch {
		return false;
	}
}

function assertAllowedPath(parsed: URL, policy: TransportGuardPolicy): void {
	const path = parsed.pathname;
	if (
		encodesPathSeparator(path) &&
		!isAllowedEncodedPath(path, policy.allowedEncodedPaths)
	) {
		throw new TransportGuardError(
			"TRANSPORT_PATH_FORBIDDEN",
			`path ${path} percent-encodes a path separator or dot segment, which this guard refuses rather than decodes: only the origin would resolve it, after every check here has passed`,
		);
	}
	if (!policy.allowedPathPrefixes.some((prefix) => path.startsWith(prefix))) {
		throw new TransportGuardError(
			"TRANSPORT_PATH_FORBIDDEN",
			`path ${path} is outside the allowlisted prefixes (${policy.allowedPathPrefixes.join(", ") || "none"})`,
		);
	}
}

/** A request over the policy cap is refused, never clamped: a clamp turns an
 *  authoring mistake into a mystery timeout instead of a named refusal. */
function assertBoundedTimeout(
	timeoutMs: JsonValue,
	maxTimeoutMs: number,
): void {
	if (
		!isJsonNumber(timeoutMs) ||
		!Number.isFinite(timeoutMs) ||
		timeoutMs <= 0
	) {
		throw new TransportGuardError(
			"TRANSPORT_TIMEOUT_EXCEEDED",
			`request timeoutMs must be a positive finite number, received ${String(timeoutMs)}`,
		);
	}
	if (!Number.isFinite(maxTimeoutMs) || maxTimeoutMs <= 0) {
		throw new TransportGuardError(
			"TRANSPORT_TIMEOUT_EXCEEDED",
			`policy maxTimeoutMs must be a positive finite number, received ${String(maxTimeoutMs)}`,
		);
	}
	if (timeoutMs > maxTimeoutMs) {
		throw new TransportGuardError(
			"TRANSPORT_TIMEOUT_EXCEEDED",
			`request timeoutMs ${timeoutMs} exceeds the policy cap of ${maxTimeoutMs}`,
		);
	}
}

function assertBoundedResponseCap(
	maxResponseBytes: JsonValue,
	policyCap: number,
): number {
	if (
		!isJsonNumber(maxResponseBytes) ||
		!Number.isFinite(maxResponseBytes) ||
		maxResponseBytes <= 0
	) {
		throw new TransportGuardError(
			"TRANSPORT_BODY_TOO_LARGE",
			`request maxResponseBytes must be a positive finite number, received ${String(maxResponseBytes)}`,
		);
	}
	if (!Number.isFinite(policyCap) || policyCap <= 0) {
		throw new TransportGuardError(
			"TRANSPORT_BODY_TOO_LARGE",
			`policy maxResponseBytes must be a positive finite number, received ${String(policyCap)}`,
		);
	}
	if (maxResponseBytes > policyCap) {
		throw new TransportGuardError(
			"TRANSPORT_BODY_TOO_LARGE",
			`request maxResponseBytes ${maxResponseBytes} exceeds the policy cap of ${policyCap}`,
		);
	}
	return maxResponseBytes;
}

/**
 * A 3xx carrying a Location is rejected outright rather than followed: the
 * provider APIs on this path document no redirects, so one is either a
 * contract change or a hijack, and neither should silently resolve with the
 * credential attached. A 3xx without a Location (a 304, say) is a normal
 * cache answer and passes through.
 */
function assertNotRedirect(response: TransportResponse): void {
	if (response.status < 300 || response.status >= 400) return;
	const location = headerValue(response.headers, "location");
	if (location === undefined) return;
	throw new TransportGuardError(
		"TRANSPORT_REDIRECT_REFUSED",
		`provider returned a ${response.status} redirect, which this transport never follows`,
		{ location: boundedPeerText(location) },
	);
}

function assertBoundedBody(
	response: TransportResponse,
	maxResponseBytes: number,
): void {
	const declared = Number(
		headerValue(response.headers, "content-length") ?? Number.NaN,
	);
	if (Number.isFinite(declared) && declared > maxResponseBytes) {
		throw new TransportGuardError(
			"TRANSPORT_BODY_TOO_LARGE",
			`provider declared a ${declared} byte response, over the ${maxResponseBytes} byte cap`,
		);
	}
	if (utf8ByteLength(response.body) > maxResponseBytes) {
		throw new TransportGuardError(
			"TRANSPORT_BODY_TOO_LARGE",
			`provider response exceeded the ${maxResponseBytes} byte cap`,
		);
	}
}

/** Case-insensitive header lookup: header names are not case-significant, and
 *  a guard that only matched one casing would be trivially bypassed. */
function headerValue(
	headers: Readonly<Record<string, string>>,
	name: string,
): string | undefined {
	const lower = name.toLowerCase();
	for (const [key, value] of Object.entries(headers)) {
		if (key.toLowerCase() === lower) return value;
	}
	return undefined;
}

/**
 * UTF-8 byte length without allocating an encoded copy. A `TextEncoder` round
 * trip would materialize a second buffer the size of a body the guard is about
 * to refuse for being too large, which is the wrong way round.
 */
function utf8ByteLength(value: string): number {
	let bytes = 0;
	for (let index = 0; index < value.length; index += 1) {
		const code = value.charCodeAt(index);
		if (code < 0x80) {
			bytes += 1;
		} else if (code < 0x800) {
			bytes += 2;
		} else if (code >= 0xd800 && code <= 0xdbff) {
			const next = index + 1 < value.length ? value.charCodeAt(index + 1) : 0;
			if (next >= 0xdc00 && next <= 0xdfff) {
				bytes += 4;
				index += 1;
			} else {
				// A lone surrogate encodes as U+FFFD, which is three bytes.
				bytes += 3;
			}
		} else {
			bytes += 3;
		}
	}
	return bytes;
}
