import { createServer, type Server, type ServerResponse } from "node:http";
import { isJsonString } from "./json.js";

export type LoopbackHandler = (
	request: Request,
) => Response | Promise<Response>;

const LOOPBACK = "127.0.0.1";
export const LOOPBACK_MAX_BODY_BYTES = 16 * 1024 * 1024;

function plain(res: ServerResponse, status: number, text: string) {
	res.writeHead(status, {
		"content-type": "text/plain; charset=utf-8",
		connection: "close",
	});
	res.end(text);
}

export async function listenOnLoopback(
	handler: LoopbackHandler,
	port: number,
): Promise<Server> {
	let authorities: ReadonlySet<string> = new Set();
	const server = createServer((req, res) => {
		const host = req.headers.host ?? "";
		if (!authorities.has(host)) {
			plain(res, 421, "misdirected request");
			req.resume();
			return;
		}
		const path = req.url ?? "/";
		if (!path.startsWith("/")) {
			plain(res, 400, "bad request target");
			req.resume();
			return;
		}
		const declared = Number(req.headers["content-length"] ?? 0);
		if (declared > LOOPBACK_MAX_BODY_BYTES) {
			plain(res, 413, "request body too large");
			req.destroy();
			return;
		}
		const chunks: Buffer[] = [];
		let size = 0;
		let refused = false;
		req.on("data", (chunk: Buffer) => {
			size += chunk.length;
			if (size > LOOPBACK_MAX_BODY_BYTES) {
				refused = true;
				plain(res, 413, "request body too large");
				req.destroy();
				return;
			}
			chunks.push(chunk);
		});
		req.on("end", () => {
			if (refused) return;
			void (async () => {
				try {
					const headers = new Headers();
					for (const [key, value] of Object.entries(req.headers)) {
						if (isJsonString(value)) headers.set(key, value);
						else if (Array.isArray(value)) headers.set(key, value.join(", "));
					}
					const method = req.method ?? "GET";
					const body = Buffer.concat(chunks);
					const init: RequestInit = { method, headers };
					if (method !== "GET" && method !== "HEAD" && body.length > 0)
						init.body = body;
					const response = await handler(
						new Request(new URL(path, `http://${host}`), init),
					);
					res.writeHead(
						response.status,
						Object.fromEntries(response.headers.entries()),
					);
					res.end(Buffer.from(await response.arrayBuffer()));
				} catch {
					if (res.headersSent) res.destroy();
					else plain(res, 500, "internal error");
				}
			})();
		});
	});
	await new Promise<void>((resolve, reject) => {
		server.once("error", reject);
		server.listen(port, LOOPBACK, () => resolve());
	});
	const address = server.address();
	const bound = address === null || isJsonString(address) ? port : address.port;
	authorities = new Set([`${LOOPBACK}:${bound}`, `localhost:${bound}`]);
	return server;
}
