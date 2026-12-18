import type { HttpTransport, TransportRequest } from "@hobo/core";
import {
	SOURCE_HTTP_MAX_ARTIFACT_BYTES,
	SOURCE_HTTP_TIMEOUT_MS,
} from "../http.js";
import {
	openRegistryHttps,
	type RegistrySourceTransport,
} from "./https-transport.js";
import type { PrivateSourceOrigins } from "./private-origins.js";

type Access = Readonly<{
	privateOrigins?: PrivateSourceOrigins;
	authorize(url: URL, method: "GET" | "POST"): Promise<boolean>;
	encoding: "utf-8" | "latin1";
	signal?: AbortSignal;
	transport?: RegistrySourceTransport;
}>;

function refused(): never {
	throw new Error("Source read refused.");
}

export function createRegistryTransport(access: Access) {
	async function read(request: TransportRequest, signal?: AbortSignal) {
		const { method, url, headers, body, timeoutMs, maxResponseBytes } = request;
		const endpoint = new URL(url);
		if (
			endpoint.href !== url ||
			endpoint.protocol !== "https:" ||
			endpoint.username ||
			endpoint.password ||
			endpoint.hash ||
			(method !== "GET" && method !== "POST") ||
			(method === "GET"
				? body !== undefined
				: !body ||
					!endpoint.pathname.endsWith("/git-upload-pack") ||
					endpoint.search ||
					headers["content-type"] !==
						"application/x-git-upload-pack-request") ||
			!Number.isSafeInteger(timeoutMs) ||
			timeoutMs <= 0 ||
			timeoutMs > SOURCE_HTTP_TIMEOUT_MS ||
			!Number.isSafeInteger(maxResponseBytes) ||
			maxResponseBytes < 1 ||
			maxResponseBytes > SOURCE_HTTP_MAX_ARTIFACT_BYTES
		)
			return refused();
		const deadline = AbortSignal.any([
			AbortSignal.timeout(timeoutMs),
			...(access.signal ? [access.signal] : []),
			...(signal ? [signal] : []),
		]);
		deadline.throwIfAborted();
		if (!(await access.authorize(new URL(url), method))) return refused();
		const response = await openRegistryHttps(
			endpoint,
			headers,
			deadline,
			body,
			access.transport,
			access.privateOrigins && {
				privateOrigins: access.privateOrigins,
				privateAccessValid: () => access.authorize(new URL(url), method),
			},
		);
		if (!response) return refused();
		const encoding = response.headers.get("content-encoding");
		if (
			(encoding && encoding.toLowerCase() !== "identity") ||
			Number(response.headers.get("content-length")) > maxResponseBytes
		) {
			await response.body?.cancel();
			return refused();
		}
		return response;
	}

	const http: HttpTransport = async (request) => {
		const response = await read(request);
		const reader = response.body?.getReader();
		const chunks: Buffer[] = [];
		let total = 0;
		try {
			while (reader) {
				const chunk = await reader.read();
				if (chunk.done) break;
				total += chunk.value.length;
				if (total > request.maxResponseBytes) return refused();
				chunks.push(Buffer.from(chunk.value));
			}
		} finally {
			await reader?.cancel().catch(() => {});
			reader?.releaseLock();
		}
		const body = Buffer.concat(chunks, total);
		return {
			status: response.status,
			headers: Object.fromEntries(response.headers),
			body:
				access.encoding === "latin1"
					? body.toString("latin1")
					: new TextDecoder("utf-8", { fatal: true }).decode(body),
		};
	};
	return {
		http,
		readTarball: (request: TransportRequest, signal: AbortSignal) =>
			request.method === "GET" ? read(request, signal) : refused(),
	};
}
