import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { createServer, type IncomingMessage } from "node:http";
import { setTimeout as wait } from "node:timers/promises";
import { parseJsonObject } from "./json.js";
import type { ClientRequest } from "./mcp-store-choice.js";
import { createOwnerDevice } from "./owner-device.js";
import {
	checkOwnerSignal,
	OwnerDeviceFailure,
	ownerFailure,
} from "./owner-device-failure.js";
import { ownerDeviceStartView } from "./owner-device-frame.js";
import { ownerDeviceView } from "./owner-device-view.js";

export type DeviceNotice = {
	verificationUri: string;
	userCode: string;
	expiresAt: number;
};
export type DeviceOptions = {
	origin: string;
	port: number;
	scope: string;
	invite?: (url: string) => void;
	announce: (notice: DeviceNotice) => void;
	signal?: AbortSignal;
};
async function read(request: IncomingMessage) {
	const chunks: Buffer[] = [];
	let size = 0;
	for await (const chunk of request) {
		if (!Buffer.isBuffer(chunk)) throw new RangeError();
		size += chunk.length;
		if (size > 98304) throw new RangeError();
		chunks.push(chunk);
	}
	return parseJsonObject(Buffer.concat(chunks).toString());
}
export async function withOwnerDevice<T>(
	options: DeviceOptions,
	run: (
		request: ClientRequest,
		signal: AbortSignal,
		progress: (status: string) => void,
	) => Promise<T>,
) {
	const site = URL.parse(options.origin);
	const origin = site?.origin;
	if (
		site?.protocol !== "https:" ||
		`${site.origin}/` !== site.href ||
		site.username ||
		site.password
	)
		throw new OwnerDeviceFailure("HOBO_OWNER_ORIGIN_INVALID");
	checkOwnerSignal(options.signal);
	const invitation = options.invite
		? `/start/${randomBytes(24).toString("base64url")}`
		: undefined;
	const limit = Date.now() + 1800000;
	let active: ReturnType<typeof createOwnerDevice> | undefined;
	let resolveStart: (
		device: ReturnType<typeof createOwnerDevice> | undefined,
	) => void = () => {};
	const started = new Promise<ReturnType<typeof createOwnerDevice> | undefined>(
		(resolve) => {
			resolveStart = resolve;
		},
	);
	let ended = false;
	function close() {
		ended = true;
		active?.close();
		resolveStart(undefined);
	}
	function start() {
		if (ended || active || options.signal?.aborted || Date.now() >= limit) {
			close();
			throw new OwnerDeviceFailure("HOBO_OWNER_PAIRING_CLOSED");
		}
		const device = createOwnerDevice(options.scope);
		active = device;
		const verificationUri = `${origin}/${device.fingerprint}`;
		try {
			options.announce({
				verificationUri,
				userCode: device.code,
				expiresAt: device.expires,
			});
		} catch {
			close();
			throw new OwnerDeviceFailure("HOBO_OWNER_ANNOUNCEMENT_FAILED");
		}
		resolveStart(device);
		return verificationUri;
	}
	const server = createServer(
		{ requestTimeout: 10000, headersTimeout: 5000 },
		async (req, res) => {
			const nonce = randomBytes(20).toString("base64");
			res.setHeader("cache-control", "no-store");
			res.setHeader("referrer-policy", "no-referrer");
			res.setHeader("x-content-type-options", "nosniff");
			res.setHeader("x-frame-options", "DENY");
			res.setHeader(
				"content-security-policy",
				`default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; connect-src 'self'; frame-ancestors 'none'; form-action 'none'; base-uri 'none'`,
			);
			try {
				if (
					req.headers.host === site.host &&
					!ended &&
					invitation &&
					req.url === invitation &&
					!active &&
					Date.now() < limit
				) {
					if (req.method === "GET") {
						res.setHeader("referrer-policy", "same-origin");
						res.setHeader(
							"content-security-policy",
							`default-src 'none'; script-src 'nonce-${nonce}'; style-src 'nonce-${nonce}'; frame-ancestors 'none'; form-action 'self'; base-uri 'none'`,
						);
						res
							.writeHead(200, { "content-type": "text/html; charset=utf-8" })
							.end(ownerDeviceStartView(nonce));
						return;
					}
					if (
						req.method === "POST" &&
						req.headers.origin === site.origin &&
						req.headers["content-type"] === "application/x-www-form-urlencoded"
					) {
						res.writeHead(303, { location: start() }).end();
						return;
					}
				}
				const device = active;
				if (req.headers.host === site.host && device?.active()) {
					if (req.method === "GET" && req.url === `/${device.fingerprint}`) {
						res
							.writeHead(200, { "content-type": "text/html; charset=utf-8" })
							.end(ownerDeviceView(nonce, device.expires));
						return;
					}
					if (
						req.method === "POST" &&
						req.url === "/exchange" &&
						req.headers.origin === site.origin &&
						req.headers["content-type"] === "application/json"
					) {
						const reply = device.packet(await read(req));
						if (reply) {
							res.writeHead(200, { "content-type": "text/plain" }).end(reply);
							return;
						}
					}
				}
			} catch {
				res.writeHead(400).end();
				return;
			}
			res.writeHead(403).end();
		},
	);
	const tick = setInterval(() => {
		if (active) active.active();
		else if (Date.now() >= limit) close();
	}, 1000);
	options.signal?.addEventListener("abort", close, { once: true });
	try {
		server.listen(options.port, "0.0.0.0");
		await once(server, "listening");
		if (ended) throw new OwnerDeviceFailure("HOBO_OWNER_PAIRING_CLOSED");
		if (invitation) options.invite?.(site.origin + invitation);
		else start();
		const device = await started;
		if (!device) throw new OwnerDeviceFailure("HOBO_OWNER_PAIRING_CLOSED");
		const approved = await device.paired;
		checkOwnerSignal(options.signal);
		if (!approved || !device.active())
			throw new OwnerDeviceFailure("HOBO_OWNER_PAIRING_CLOSED");
		try {
			const result = await run(device.request, device.signal, device.progress);
			device.progress("Completed");
			return result;
		} catch (error) {
			device.progress("Stopped");
			throw ownerFailure(
				error instanceof Error ? error : undefined,
				device.signal.aborted
					? "HOBO_OWNER_CANCELLED"
					: "HOBO_OWNER_OPERATION_FAILED",
			);
		} finally {
			if (device.active()) await wait(1600);
		}
	} catch (error) {
		throw ownerFailure(
			error instanceof Error ? error : undefined,
			options.signal?.aborted
				? "HOBO_OWNER_CANCELLED"
				: "HOBO_OWNER_HOST_UNAVAILABLE",
		);
	} finally {
		clearInterval(tick);
		options.signal?.removeEventListener("abort", close);
		close();
		server.close();
		server.closeAllConnections();
	}
}
