import {
	assertAllowedEndpoint,
	createBoundedFetchTransport,
	guardTransport,
	TransportGuardError,
} from "@hobo/core";
import type { JsonObject, JsonValue } from "@hobo/core/json";
import {
	isJsonArray,
	isJsonNumber,
	isJsonObject,
	isJsonString,
} from "@hobo/core/json-value";
import { parseGithubAppInstallationRef } from "@hobo/secrets-locators/github-app";
import {
	GITHUB_API_VERSION,
	GITHUB_MAX_RESPONSE_BYTES,
	GITHUB_TIMEOUT_MS,
	parseGithubApiBinding,
} from "./api.js";

type ReadFailure =
	| "SOURCE_PENDING"
	| "WRONG_TARGET"
	| "AMBIGUOUS_ASSET"
	| "INTEGRITY_MISMATCH"
	| "UNTRUSTED_PUBLISHER"
	| "CANCELLED"
	| "LIMIT_EXCEEDED";

export class GithubReleaseAssetError extends Error {
	readonly code: ReadFailure;
	readonly retryAfterMs?: number;
	constructor(code: ReadFailure, retryAfterMs?: number) {
		super(code);
		this.name = "GithubReleaseAssetError";
		this.code = code;
		if (retryAfterMs !== undefined) this.retryAfterMs = retryAfterMs;
	}
}

export function fail(code: ReadFailure): never {
	throw new GithubReleaseAssetError(code);
}

export async function readRelease<T>(
	cancel: AbortSignal | undefined,
	run: (signal: AbortSignal) => Promise<T>,
): Promise<T> {
	const deadline = AbortSignal.timeout(GITHUB_TIMEOUT_MS);
	const signal = cancel ? AbortSignal.any([deadline, cancel]) : deadline;
	try {
		return await run(signal);
	} catch (error) {
		if (cancel?.aborted) fail("CANCELLED");
		if (deadline.aborted) fail("SOURCE_PENDING");
		if (error instanceof GithubReleaseAssetError) throw error;
		if (error instanceof TransportGuardError) {
			if (error.code === "TRANSPORT_BODY_TOO_LARGE") fail("LIMIT_EXCEEDED");
			if (error.code !== "TRANSPORT_TIMEOUT_EXCEEDED") fail("WRONG_TARGET");
		}
		return fail("SOURCE_PENDING");
	}
}

export type GithubReleaseSession = Readonly<{
	credentialRef: string;
	repositoryId: string;
	installationId: number;
	resolveInstallation: (
		credentialRef: string,
		signal: AbortSignal,
	) => Promise<
		Readonly<{
			credentialRef: string;
			installationId: number;
			contents: "read" | "write" | "none";
			token: string;
		}>
	>;
	fetchImpl: typeof globalThis.fetch;
}>;

const api = parseGithubApiBinding({ kind: "github.com" });
const maxPages = 100;
const maxRequests = 500;
const maxAttempts = 2;
const downloadPolicy = {
	allowedHosts: [
		"release-assets.githubusercontent.com",
		"objects.githubusercontent.com",
	],
	allowedPathPrefixes: [
		"/github-production-release-asset/",
		"/github-production-release-asset-2e65be/",
	],
	maxTimeoutMs: GITHUB_TIMEOUT_MS,
	maxResponseBytes: 512 * 1024 * 1024,
};

function responseStatus(status: number, headers: Headers): void {
	if (status === 200) return;
	const delay = headers.get("retry-after");
	const limited =
		status === 429 ||
		(status === 403 &&
			(delay !== null || headers.get("x-ratelimit-remaining") === "0"));
	if (status === 404 || status === 408 || status >= 500 || limited) {
		let retryAfterMs: number | undefined;
		if (delay !== null) {
			const ms = /^[0-9]+$/u.test(delay)
				? Number(delay) * 1000
				: Date.parse(delay) - Date.now();
			if (Number.isSafeInteger(ms) && ms > 0) retryAfterMs = ms;
		}
		throw new GithubReleaseAssetError("SOURCE_PENDING", retryAfterMs);
	}
	if (status === 206) fail("INTEGRITY_MISMATCH");
	fail("WRONG_TARGET");
}

export function idOf(id: JsonValue | undefined): string {
	if (!isJsonNumber(id) || !Number.isSafeInteger(id) || id <= 0)
		fail("INTEGRITY_MISMATCH");
	return String(id);
}

export function discard(response: Response): void {
	void response.body?.cancel().catch(() => {});
}

function signedLocation(response: Response, repositoryId: string): URL {
	const location = response.headers.get("location");
	if (!location || location.length > 16384) fail("WRONG_TARGET");
	const endpoint = assertAllowedEndpoint(location, downloadPolicy);
	if (
		endpoint.hash !== "" ||
		!endpoint.search ||
		endpoint.pathname.split("/")[2] !== repositoryId
	)
		fail("WRONG_TARGET");
	return endpoint;
}

export function githubReleaseReader(
	session: GithubReleaseSession,
	signal: AbortSignal,
) {
	const repo = parseGithubAppInstallationRef(session.credentialRef);
	if (
		!repo ||
		!Number.isSafeInteger(session.installationId) ||
		session.installationId <= 0
	)
		fail("WRONG_TARGET");
	const name = `${repo.owner}/${repo.repo}`;
	const base = `${api.base}/repos/${name}`;
	const transport = guardTransport(
		createBoundedFetchTransport({
			fetchImpl: async (input, init) => {
				const response = await session.fetchImpl(input, {
					...init,
					credentials: "omit",
					signal: init?.signal
						? AbortSignal.any([signal, init.signal])
						: signal,
				});
				if (response.redirected) {
					discard(response);
					return fail("WRONG_TARGET");
				}
				return response;
			},
		}),
		api.policy,
	);

	async function headers(accept: string) {
		signal.throwIfAborted();
		const auth = await session
			.resolveInstallation(session.credentialRef, signal)
			.catch(() => fail("WRONG_TARGET"));
		if (
			auth.credentialRef !== session.credentialRef ||
			auth.installationId !== session.installationId ||
			(auth.contents !== "read" && auth.contents !== "write") ||
			!isJsonString(auth.token) ||
			!/^[!-~]{1,8192}$/u.test(auth.token)
		)
			fail("WRONG_TARGET");
		signal.throwIfAborted();
		return {
			Accept: accept,
			Authorization: `Bearer ${auth.token}`,
			"X-GitHub-Api-Version": GITHUB_API_VERSION,
		};
	}

	let requests = 0;
	async function metadata(path: string) {
		if (++requests > maxRequests) fail("LIMIT_EXCEEDED");
		const response = await transport({
			method: "GET",
			url: base + path,
			headers: await headers("application/vnd.github+json"),
			timeoutMs: GITHUB_TIMEOUT_MS,
			maxResponseBytes: GITHUB_MAX_RESPONSE_BYTES,
		});
		const received = new Headers(response.headers);
		responseStatus(response.status, received);
		let body: JsonValue;
		try {
			body = JSON.parse(response.body);
		} catch {
			return fail("INTEGRITY_MISMATCH");
		}
		return { body, more: /;\s*rel="next"/iu.test(received.get("link") ?? "") };
	}

	async function checkRepository() {
		const { body } = await metadata("");
		if (
			!isJsonObject(body) ||
			idOf(body.id) !== session.repositoryId ||
			!isJsonString(body.full_name) ||
			body.full_name.toLowerCase() !== name.toLowerCase()
		)
			fail("WRONG_TARGET");
	}

	async function* pages(path: string): AsyncGenerator<JsonObject> {
		for (let page = 1; page <= maxPages; page++) {
			const { body, more } = await metadata(
				`${path}?per_page=100&page=${page}`,
			);
			if (!isJsonArray(body) || body.length > 100) fail("INTEGRITY_MISMATCH");
			for (const item of body) {
				if (!isJsonObject(item)) fail("INTEGRITY_MISMATCH");
				yield item;
			}
			if (!more) return;
		}
		fail("LIMIT_EXCEEDED");
	}

	async function download(id: string) {
		const endpoint = assertAllowedEndpoint(
			`${base}/releases/assets/${id}`,
			api.policy,
		);
		const accept = "application/octet-stream";
		for (let attempt = 1; attempt <= maxAttempts; attempt++) {
			const options = {
				method: "GET",
				credentials: "omit",
				redirect: "manual",
				signal,
			} as const;
			let response = await session.fetchImpl(endpoint.href, {
				...options,
				headers: await headers(accept),
			});
			if (!response.redirected && response.status === 302) {
				discard(response);
				response = await session.fetchImpl(
					signedLocation(response, session.repositoryId).href,
					{
						...options,
						headers: { Accept: accept },
					},
				);
				if (
					!response.redirected &&
					(response.status === 401 || response.status === 403) &&
					!response.headers.has("retry-after")
				) {
					discard(response);
					continue;
				}
			}
			if (response.redirected || response.status !== 200) discard(response);
			if (response.redirected) fail("WRONG_TARGET");
			responseStatus(response.status, response.headers);
			return response;
		}
		return fail("SOURCE_PENDING");
	}

	return { checkRepository, metadata, pages, download };
}
