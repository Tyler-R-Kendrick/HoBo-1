import type { IncomingMessage, ServerResponse } from "node:http";
import type { PrincipalRef } from "@hobo/core";
import type { CdHttpResponse, OpenApiDocument } from "./server.js";

export type CdActionContext = Readonly<{
	tenant: string;
	principal: PrincipalRef;
	now: () => number;
	signal: AbortSignal;
}>;

type Failure =
	| "INVALID_REQUEST"
	| "UNAUTHENTICATED"
	| "DENIED"
	| "NOT_FOUND"
	| "THROTTLED"
	| "UNAVAILABLE"
	| "METHOD_NOT_ALLOWED"
	| "PAYLOAD_TOO_LARGE"
	| "UNSUPPORTED_MEDIA_TYPE";

export type CdActionEndpoint = Readonly<{
	invoke(
		verb: string,
		body: Uint8Array,
		ctx: CdActionContext,
	): Promise<CdHttpResponse>;
	error(reason: Failure): CdHttpResponse;
	openapi(): OpenApiDocument;
}>;

type Credentials = Readonly<{ kind: "bearer" | "cookie"; value: string }>;
export type CdOperatorSession = Readonly<{
	tenant: string;
	principal: PrincipalRef;
	audience: "cd-operator";
}> &
	(
		| Readonly<{ kind: "bearer" }>
		| Readonly<{
				kind: "cookie";
				verifyCsrf(token: string, signal: AbortSignal): Promise<boolean>;
		  }>
	);

export type CdActionMount = Readonly<{
	tenant: string;
	endpoint: CdActionEndpoint;
	authenticate(
		credentials: Credentials,
		signal: AbortSignal,
	): Promise<CdOperatorSession | undefined>;
	origin?: string;
	timeoutMs?: number;
	requestsPerMinute?: number;
	now?: () => number;
}>;

const MAX_BYTES = 65536;
const RESERVED = /^\/v1\/cd\/actions(?:\/|$)/u;
const ROUTE = /^\/v1\/cd\/actions\/([a-z][a-z-]{0,63})$/u;

function reservesActions(raw: string, path: string) {
	if (RESERVED.test(path)) return true;
	const candidate = raw.split(/[?#]/u, 1)[0] ?? "";
	if (RESERVED.test(candidate)) return true;
	if (!/[\\%]|\/\//u.test(candidate)) return false;
	try {
		const decoded = decodeURIComponent(candidate)
			.replaceAll("\\", "/")
			.replace(/\/{2,}/gu, "/");
		return (
			RESERVED.test(decoded) ||
			(decoded.startsWith("/v1/cd/") && /%[0-9a-f]{2}/iu.test(decoded))
		);
	} catch {
		return candidate.startsWith("/v1/cd/");
	}
}

function ambiguous(headers: IncomingMessage["headersDistinct"]) {
	return Object.entries(headers).some(
		([key, values]) =>
			(values?.length ?? 0) > 1 ||
			key === "forwarded" ||
			key === "proxy-authorization" ||
			key === "dpop" ||
			key.startsWith("x-forwarded-") ||
			key.startsWith("x-hobo-") ||
			key === "x-real-ip" ||
			key === "x-http-method-override",
	);
}

function credentials(req: IncomingMessage): Credentials | undefined {
	const { cookie, authorization } = req.headers;
	if (cookie && !authorization) return { kind: "cookie", value: cookie };
	if (authorization && !cookie && /^Bearer [!-~]+$/iu.test(authorization))
		return { kind: "bearer", value: authorization };
	return undefined;
}

function throttle(limit: number) {
	const buckets = new Map<string, { expiresAt: number; count: number }>();
	return (session: CdOperatorSession, at: number) => {
		const key = JSON.stringify([
			session.tenant,
			session.principal.kind,
			session.principal.id,
		]);
		const current = buckets.get(key);
		if (current && at < current.expiresAt) {
			if (current.count >= limit) return false;
			current.count++;
			return true;
		}
		if (buckets.size >= 4096) {
			for (const [id, bucket] of buckets)
				if (bucket.expiresAt <= at) buckets.delete(id);
			if (buckets.size >= 4096) return false;
		}
		buckets.set(key, { expiresAt: at + 60000, count: 1 });
		return true;
	};
}

function emit(res: ServerResponse, status: number, body: Uint8Array) {
	if (res.destroyed || res.writableEnded) return;
	res.setHeader("cache-control", "no-store");
	res.setHeader("content-type", "application/json; charset=utf-8");
	res.setHeader("x-content-type-options", "nosniff");
	if (status === 405) res.setHeader("allow", "POST");
	if (status === 429) res.setHeader("retry-after", "60");
	res.writeHead(status);
	res.end(body);
}

export function createActionListener(
	mount: CdActionMount | undefined,
	read: (
		req: IncomingMessage,
		limit: number,
	) => Promise<Uint8Array | undefined>,
) {
	const now = mount?.now ?? Date.now;
	const timeout = mount?.timeoutMs ?? 15000;
	const limit = mount?.requestsPerMinute ?? 60;
	const allow = throttle(limit);
	if (
		!Number.isSafeInteger(timeout) ||
		timeout < 1 ||
		timeout > 120000 ||
		!Number.isSafeInteger(limit) ||
		limit < 1
	)
		throw new Error("Invalid CD command limits");
	const origin = mount?.origin;
	if (
		origin &&
		(new URL(origin).origin !== origin || !/^https?:\/\//u.test(origin))
	)
		throw new Error("Invalid command origin");
	async function execute(
		active: CdActionMount,
		req: IncomingMessage,
		path: string,
		signal: AbortSignal,
	) {
		const { endpoint } = active;
		const verb = ROUTE.exec(path)?.[1];
		if (req.url !== path || !verb) return endpoint.error("INVALID_REQUEST");
		if (req.method !== "POST") return endpoint.error("METHOD_NOT_ALLOWED");
		if (ambiguous(req.headersDistinct)) return endpoint.error("DENIED");
		const headers = req.headers;
		if (
			!/^application\/json(?:\s*;\s*charset=utf-8)?$/iu.test(
				headers["content-type"] ?? "",
			) ||
			headers["content-encoding"] !== undefined
		)
			return endpoint.error("UNSUPPORTED_MEDIA_TYPE");
		if (Number(headers["content-length"]) > MAX_BYTES)
			return endpoint.error("PAYLOAD_TOO_LARGE");
		const auth = credentials(req);
		if (!auth) return endpoint.error("UNAUTHENTICATED");
		if (
			(auth.kind === "cookie" || headers.origin !== undefined) &&
			(!origin ||
				headers.origin !== origin ||
				headers.host !== new URL(origin).host ||
				(headers["sec-fetch-site"] !== undefined &&
					headers["sec-fetch-site"] !== "same-origin"))
		)
			return endpoint.error("DENIED");
		const session = await active.authenticate(auth, signal);
		if (
			!session ||
			session.kind !== auth.kind ||
			session.audience !== "cd-operator" ||
			!session.principal.id.trim()
		)
			return endpoint.error("UNAUTHENTICATED");
		if (
			!active.tenant.trim() ||
			session.tenant !== active.tenant ||
			session.principal.kind === "system"
		)
			return endpoint.error("DENIED");
		if (!allow(session, now())) return endpoint.error("THROTTLED");
		if (session.kind === "cookie") {
			const token = headers["x-csrf-token"];
			if (
				!token ||
				Array.isArray(token) ||
				!(await session.verifyCsrf(token, signal))
			)
				return endpoint.error("DENIED");
		}
		signal.throwIfAborted();
		const body = await read(req, MAX_BYTES);
		signal.throwIfAborted();
		if (body === undefined) return endpoint.error("PAYLOAD_TOO_LARGE");
		return endpoint.invoke(verb, body, {
			tenant: session.tenant,
			principal: session.principal,
			now,
			signal,
		});
	}

	return async (req: IncomingMessage, res: ServerResponse, path: string) => {
		if (!reservesActions(req.url ?? "", path)) return false;
		if (!mount) {
			req.resume();
			emit(res, 404, Buffer.from('{"ok":false,"code":"not-found"}'));
			return true;
		}
		const controller = new AbortController();
		const disconnect = () => controller.abort();
		res.once("close", disconnect);
		req.once("aborted", disconnect);
		const deadline = setTimeout(disconnect, timeout);
		try {
			const stop = new Promise<undefined>((resolve) =>
				controller.signal.addEventListener("abort", () => resolve(undefined), {
					once: true,
				}),
			);
			const response =
				(await Promise.race([
					execute(mount, req, path, controller.signal),
					stop,
				]).catch(() => undefined)) ?? mount.endpoint.error("UNAVAILABLE");
			if (!req.complete) res.setHeader("connection", "close");
			if (!(response.body instanceof Uint8Array))
				throw new Error("Expected a command response");
			emit(res, response.status, response.body);
		} catch {
			emit(res, 503, Buffer.from('{"ok":false,"code":"UNAVAILABLE"}'));
		} finally {
			clearTimeout(deadline);
			res.off("close", disconnect);
			req.off("aborted", disconnect);
			if (!req.complete) req.resume();
		}
		return true;
	};
}
