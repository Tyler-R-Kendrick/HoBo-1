// One outbound call: bounded time and size, status mapped to typed failures.
// Credentials arrive per call from the CredentialResolver and are placed in
// headers only; they are never logged, recorded or returned.

import type { CredentialResolver } from "@hobo/cd-core";
import type {
	HttpTransport,
	JsonObject,
	JsonValue,
	TransportMethod,
	TransportResponse,
} from "@hobo/core";
import { GitopsError } from "./errors.js";
import { isJsonObject, isJsonString } from "./json.js";

export const CALL_TIMEOUT_MS = 15_000;
export const MAX_RESPONSE_BYTES = 4_194_304;

export type Call = Readonly<{
	method: TransportMethod;
	url: string;
	headers?: Readonly<Record<string, string>>;
	body?: string;
}>;

export async function send(
	http: HttpTransport,
	call: Call,
): Promise<TransportResponse> {
	try {
		return await http({
			method: call.method,
			url: call.url,
			headers: { accept: "application/json", ...call.headers },
			...(call.body !== undefined ? { body: call.body } : undefined),
			timeoutMs: CALL_TIMEOUT_MS,
			maxResponseBytes: MAX_RESPONSE_BYTES,
		});
	} catch (error) {
		throw new GitopsError(
			"gitops-host-unavailable",
			`${call.method} ${new URL(call.url).pathname}: ${error instanceof Error ? error.message : String(error)}`,
		);
	}
}

export function hostFailure(
	response: TransportResponse,
	what: string,
): GitopsError {
	const { status } = response;
	if (status === 401 || status === 403)
		return new GitopsError(
			"gitops-host-auth-failed",
			`${what}: HTTP ${status}`,
			status,
		);
	if (status === 404)
		return new GitopsError(
			"gitops-host-not-found",
			`${what}: HTTP 404`,
			status,
		);
	if (status === 409 || status === 412 || status === 422) {
		return new GitopsError(
			"gitops-host-conflict",
			`${what}: HTTP ${status}`,
			status,
		);
	}
	if (status === 429 || status >= 500)
		return new GitopsError(
			"gitops-host-unavailable",
			`${what}: HTTP ${status}`,
			status,
		);
	return new GitopsError(
		"gitops-host-response-invalid",
		`${what}: HTTP ${status}`,
		status,
	);
}

export function ok(response: TransportResponse): boolean {
	return response.status >= 200 && response.status < 300;
}

export function parseJson(
	response: TransportResponse,
	what: string,
): JsonObject {
	let value: JsonValue;
	try {
		value = JSON.parse(response.body) as JsonValue;
	} catch {
		throw new GitopsError(
			"gitops-host-response-invalid",
			`${what}: body is not JSON`,
		);
	}
	if (!isJsonObject(value)) {
		throw new GitopsError(
			"gitops-host-response-invalid",
			`${what}: body is not a JSON object`,
		);
	}
	return value;
}

export function pick(
	value: JsonValue | undefined,
	path: string,
): string | undefined {
	let cursor = value;
	for (const key of path.split(".")) {
		if (!isJsonObject(cursor)) return undefined;
		cursor = cursor[key];
	}
	return isJsonString(cursor) ? cursor : undefined;
}

/** Resolve the `token` behind a credential reference for one scoped use. */
export async function token(
	credentials: CredentialResolver,
	ref: string,
	scope: string,
): Promise<string> {
	const resolved = await credentials.resolve(ref, scope);
	const value = resolved.token;
	if (value === undefined || value === "") {
		throw new GitopsError(
			"gitops-credential-missing",
			`credential ${ref} has no token`,
		);
	}
	return value;
}

export function encodePath(path: string): string {
	return path.split("/").map(encodeURIComponent).join("/");
}
