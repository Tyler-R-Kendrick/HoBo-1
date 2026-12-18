import type { X509Certificate } from "node:crypto";
import { createServer, request } from "node:https";
import { setTimeout as delay } from "node:timers/promises";
import { TLSSocket } from "node:tls";
import { create, toBinary } from "@bufbuild/protobuf";
import {
	type ParsedHostLease,
	parseHostLease,
} from "../_generated/cue/management/parse.js";
import { HostLeaseSchema } from "../_generated/operations_pb.js";

type Credentials = Readonly<{
	ca: string | Buffer;
	cert: string | Buffer;
	key: string | Buffer;
}>;
type Identity = Pick<ParsedHostLease, "tenant" | "host" | "principal">;
type Peer = (certificate: X509Certificate) => Identity | undefined;
const path = "/v1/hosts/heartbeat";
const mime = "application/x-protobuf";
const limit = 1024;

export class HostRefusal extends Error {}

function secure(credentials: Credentials) {
	return {
		key: credentials.key,
		cert: credentials.cert,
		ca: credentials.ca,
		minVersion: "TLSv1.3",
		rejectUnauthorized: true,
	} as const;
}

export function heartbeatEndpoint(
	credentials: Credentials,
	identity: Peer,
	decode: (bytes: Uint8Array) => ParsedHostLease,
	accept: (actor: Identity, lease: ParsedHostLease) => void,
) {
	const endpoint = createServer(
		{
			...secure(credentials),
			requestCert: true,
			handshakeTimeout: 5000,
			requestTimeout: 5000,
			headersTimeout: 5000,
			connectionsCheckingInterval: 1000,
			maxHeaderSize: 4096,
		},
		async (req, res) => {
			res.setHeader("cache-control", "no-store");
			res.setHeader("connection", "close");
			const deny = () => res.writeHead(403).end();
			try {
				const socket = req.socket;
				if (
					!(socket instanceof TLSSocket) ||
					!socket.authorized ||
					req.method !== "POST" ||
					req.url !== path ||
					req.headers["content-type"] !== mime ||
					req.headers["transfer-encoding"] !== undefined
				)
					return deny();
				const size = Number(req.headers["content-length"]);
				if (!Number.isSafeInteger(size) || size <= 0 || size > limit)
					return deny();
				const parts: Buffer[] = [];
				let length = 0;
				for await (const value of req) {
					if (!Buffer.isBuffer(value)) return deny();
					length += value.byteLength;
					if (length > size) return deny();
					parts.push(value);
				}
				if (length !== size || !req.complete) return deny();
				const cert = socket.getPeerX509Certificate();
				const actor = cert && identity(cert);
				if (!actor || Date.parse(cert.validTo) <= Date.now()) return deny();
				const lease = decode(Buffer.concat(parts));
				if (
					actor.tenant !== lease.tenant ||
					actor.principal !== lease.principal ||
					actor.host !== lease.host
				)
					return deny();
				try {
					accept(actor, lease);
				} catch (error) {
					if (error instanceof HostRefusal) return deny();
					return res.writeHead(503).end();
				}
				return res.writeHead(204).end();
			} catch {
				return deny();
			}
		},
	);
	endpoint.maxConnections = 128;
	endpoint.maxRequestsPerSocket = 1;
	return endpoint;
}

export async function sendHeartbeat(
	credentials: Credentials,
	controller: URL,
	input: ParsedHostLease,
	abort?: AbortSignal,
) {
	if (
		controller.protocol !== "https:" ||
		controller.username ||
		controller.password ||
		controller.search ||
		controller.hash ||
		controller.pathname !== "/"
	)
		throw new Error("Expected a trusted HTTPS controller origin");
	const lease = parseHostLease(input);
	const frame = toBinary(HostLeaseSchema, create(HostLeaseSchema, lease));
	if (frame.byteLength > limit) throw new Error("Oversized host lease");
	const timeout = AbortSignal.timeout(5000);
	return new Promise<"accepted" | "refused" | "unavailable">((resolve) => {
		const req = request(
			new URL(path, controller),
			{
				...secure(credentials),
				agent: false,
				method: "POST",
				headers: { "content-type": mime, "content-length": frame.byteLength },
				signal: abort ? AbortSignal.any([timeout, abort]) : timeout,
			},
			(res) => {
				res.on("error", () => resolve("unavailable"));
				res.on("close", () => {
					if (!res.complete) resolve("unavailable");
				});
				res.on("end", () =>
					resolve(
						res.complete && res.statusCode === 204
							? "accepted"
							: res.statusCode === 403
								? "refused"
								: "unavailable",
					),
				);
				res.resume();
			},
		);
		req.on("error", () => resolve("unavailable"));
		req.end(frame);
	});
}

export const lifetime = 300_000;

export async function runHeartbeat(
	expires: number,
	stop: AbortSignal,
	send: (signal: AbortSignal) => ReturnType<typeof sendHeartbeat>,
	pause = (ms: number) => delay(ms, undefined, { signal: stop }),
) {
	const start = Date.now();
	const until = performance.now() + Math.min(lifetime, expires - start);
	const remaining = () =>
		Math.min(expires - Date.now(), Math.ceil(until - performance.now()));
	let retry = 1000;
	while (!stop.aborted) {
		const left = remaining();
		if (left <= 0 || left > lifetime || Date.now() < start) return "expired";
		const outcome = await send(
			AbortSignal.any([stop, AbortSignal.timeout(Math.min(5000, left))]),
		);
		if (stop.aborted) break;
		if (outcome === "refused") return "refused";
		const normal = outcome === "accepted";
		const interval = Math.min(remaining(), normal ? 15_000 : retry);
		if (interval <= 0) return "expired";
		retry = normal ? 1000 : Math.min(15_000, 2 * retry);
		try {
			await pause(interval);
		} catch (error) {
			if (!stop.aborted) throw error;
		}
	}
	return "stopped";
}

export async function maintainHeartbeat(
	credentials: Credentials,
	controller: URL,
	input: ParsedHostLease,
	stop: AbortSignal,
) {
	const target = new URL(controller.href);
	const lease = parseHostLease({ ...input });
	return runHeartbeat(lease.expiresMs, stop, (signal) =>
		sendHeartbeat(credentials, target, lease, signal),
	);
}
