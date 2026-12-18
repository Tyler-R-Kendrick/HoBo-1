import { chmodSync } from "node:fs";
import { createServer as httpServer } from "node:http";
import { createServer, type Server, type Socket } from "node:net";
import { join } from "node:path";
import { PassThrough, Writable } from "node:stream";
import { z } from "zod";
import { privateDirectory } from "./owner-grant.js";

const issued = z.object({ iat: z.number().int() });
function issuedAfterBoot(auth: string, boot: number) {
	try {
		const payload = auth.split(".")[1];
		return (
			payload !== undefined &&
			issued.parse(JSON.parse(Buffer.from(payload, "base64url").toString()))
				.iat > boot
		);
	} catch {
		return false;
	}
}
function listen(server: Server, file: string, mode: number) {
	return new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(file, () => {
			server.off("error", reject);
			try {
				chmodSync(file, mode);
				resolve();
			} catch (error) {
				reject(error);
			}
		});
	});
}

export async function ownerTransport(options: {
	directory: string;
	origin: string;
	read: (request: Request) => Promise<Response>;
	control: (input: PassThrough, output: Writable) => Promise<void>;
}) {
	privateDirectory(options.directory, 0o710);
	const boot = Math.floor(Date.now() / 1000);
	const route = "/v1/hobo/relay-config";
	const host = new URL(options.origin).host;
	const reader = httpServer(
		{ maxHeaderSize: 12288, headersTimeout: 5000, requestTimeout: 10000 },
		async (req, res) => {
			res.setHeader("Cache-Control", "private, no-store");
			const deny = (status: number) => {
				res.writeHead(status, { Connection: "close" });
				res.end();
			};
			if (
				req.method !== "GET" ||
				req.url !== route ||
				req.headers.host !== host ||
				req.headers["transfer-encoding"] ||
				Number(req.headers["content-length"] ?? 0) !== 0
			)
				return deny(404);
			const auth = req.headers.authorization;
			if (
				!auth?.startsWith("Bearer ") ||
				auth.length > 8192 ||
				req.headersDistinct.authorization?.length !== 1
			)
				return deny(401);
			if (!issuedAfterBoot(auth, boot)) return deny(403);
			const abort = new AbortController();
			res.once("close", () => abort.abort());
			try {
				const response = await options.read(
					new Request(options.origin + route, {
						headers: { Authorization: auth },
						signal: AbortSignal.any([abort.signal, AbortSignal.timeout(9500)]),
					}),
				);
				if (response.status !== 200) return deny(response.status);
				const bytes = Buffer.from(await response.arrayBuffer());
				res.writeHead(200, {
					"Content-Type": "application/json",
					Vary: "Authorization",
				});
				res.end(bytes);
			} catch {
				deny(503);
			}
		},
	);
	reader.maxConnections = 64;
	reader.setTimeout(12000, (socket) => socket.destroy());
	let current: Socket | undefined;
	let pending: Promise<void> | undefined;
	const control = createServer((socket) => {
		if (current) {
			socket.destroy();
			return;
		}
		current = socket;
		const input = new PassThrough();
		input.setEncoding("utf8");
		const output = new Writable({
			write(chunk, _encoding, done) {
				if (!socket.destroyed) socket.write(chunk);
				done();
			},
		});
		socket.on("error", () => socket.destroy());
		socket.once("close", () => input.end());
		socket.pipe(input);
		pending = options
			.control(input, output)
			.catch(() => socket.destroy())
			.then(() => {
				socket.destroy();
				output.end();
				current = undefined;
			});
	});
	const stop = async () => {
		current?.destroy();
		reader.closeAllConnections();
		await Promise.all(
			[reader, control].map(
				(server) =>
					new Promise<void>((resolve) => server.close(() => resolve())),
			),
		);
		await pending;
	};
	try {
		await listen(control, join(options.directory, "control.sock"), 0o600);
		await listen(reader, join(options.directory, "reader.sock"), 0o660);
		return stop;
	} catch (error) {
		await stop();
		throw error;
	}
}
