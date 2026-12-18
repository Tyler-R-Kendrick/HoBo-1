import { randomBytes } from "node:crypto";
import { existsSync, readFileSync, statSync } from "node:fs";
import {
	createServer,
	type IncomingMessage,
	type ServerResponse,
} from "node:http";
import { extname, resolve, sep } from "node:path";
import { fileURLToPath } from "node:url";
import { liveSession } from "../src/lib/examples/live/session.js";

const root = fileURLToPath(new URL("../dist", import.meta.url));
const port = Number(process.env.HOBO_EXAMPLES_PORT ?? 4321);
const local = "127.0.0.1:" + port;
const origin = process.env.HOBO_EXAMPLES_ORIGIN ?? "http://" + local;
const trusted = new URL(origin);
if (
	trusted.origin !== origin ||
	(trusted.protocol !== "https:" && origin !== "http://" + local)
)
	throw new Error(
		"Expected the exact HTTPS origin of a protected reverse proxy, or the local default.",
	);
if (!existsSync(resolve(root, "examples/index.html")))
	throw new Error("Build the site first with pnpm --dir site build.");
const cookieName =
	(trusted.protocol === "https:" ? "__Host-" : "") + "hobo_examples_" + port;
const sessions = new Map<
	string,
	{ handle: ReturnType<typeof liveSession>; until: number }
>();
function prune() {
	for (const [key, value] of sessions)
		if (value.until < Date.now()) sessions.delete(key);
}
setInterval(prune, 60_000).unref();

function stop(res: ServerResponse, status: number) {
	res.writeHead(status, { "Content-Type": "application/json" });
	res.end(
		JSON.stringify({
			error: "Open the live examples again to start a new private session.",
		}),
	);
}

async function api(req: IncomingMessage, res: ServerResponse, url: URL) {
	res.setHeader("Cache-Control", "no-store");
	prune();
	const post = req.method === "POST";
	if (post) {
		if (
			req.headers.origin !== origin ||
			req.headers["x-hobo-example"] !== "1" ||
			req.headers["content-type"] !== "application/json"
		)
			return stop(res, 403);
	} else if (
		req.method !== "GET" ||
		!/^\/api\/live\/github\/(workflow|installed|callback)$/u.test(url.pathname)
	) {
		return stop(res, 405);
	}
	let key = req.headers.cookie
		?.split(/;\s*/u)
		.find((pair) => pair.startsWith(cookieName + "="))
		?.slice(cookieName.length + 1);
	let session = key ? sessions.get(key) : undefined;
	if (!session) {
		if (!post && !url.pathname.endsWith("/workflow")) return stop(res, 403);
		if (sessions.size >= 64) return stop(res, 429);
		key = randomBytes(32).toString("base64url");
		session = { handle: liveSession(origin), until: 0 };
		if (post) {
			sessions.set(key, session);
			res.setHeader(
				"Set-Cookie",
				cookieName +
					"=" +
					key +
					"; Path=/; HttpOnly; SameSite=Lax" +
					(trusted.protocol === "https:" ? "; Secure" : ""),
			);
		}
	}
	session.until = Date.now() + 65 * 60_000;
	let body = "";
	if (post) {
		req.setEncoding("utf8");
		for await (const chunk of req) {
			body += chunk;
			if (
				body.length >
				(url.pathname === "/api/live/deploy"
					? 270000
					: url.pathname === "/api/live/connection/unlock"
						? 18000
						: 8192)
			)
				return stop(res, 413);
		}
	}
	const result = await session.handle(
		new Request(url, post ? { method: "POST", body } : {}),
	);
	result.headers.forEach((value, name) => {
		res.setHeader(name, value);
	});
	res.writeHead(result.status);
	res.end(Buffer.from(await result.arrayBuffer()));
}

const mime = new Map(
	Object.entries({
		".html": "text/html;charset=utf-8",
		".css": "text/css",
		".js": "text/javascript",
		".mjs": "text/javascript",
		".json": "application/json",
		".wasm": "application/wasm",
		".svg": "image/svg+xml",
		".png": "image/png",
		".woff2": "font/woff2",
		".webp": "image/webp",
		".ico": "image/x-icon",
		".jpg": "image/jpeg",
		".webmanifest": "application/manifest+json",
	}),
);

createServer(async (req, res) => {
	res.setHeader("Referrer-Policy", "no-referrer");
	res.setHeader("X-Content-Type-Options", "nosniff");
	res.setHeader("X-Frame-Options", "DENY");
	try {
		if (req.headers.host !== trusted.host) return stop(res, 403);
		const url = new URL(req.url ?? "/", origin);
		if (url.origin !== origin) return stop(res, 403);
		if (url.pathname.startsWith("/api/live/")) return await api(req, res, url);
		if (req.method !== "GET" && req.method !== "HEAD") return stop(res, 405);
		if (url.pathname === "/") {
			res.writeHead(302, { location: "/HoBo/examples/" });
			res.end();
			return;
		}
		if (!url.pathname.startsWith("/HoBo/")) return stop(res, 404);
		let file = resolve(root, decodeURIComponent(url.pathname.slice(6)));
		if ((file !== root && !file.startsWith(root + sep)) || !existsSync(file))
			return stop(res, 404);
		if (statSync(file).isDirectory()) file = resolve(file, "index.html");
		if (!existsSync(file)) return stop(res, 404);
		res.writeHead(200, {
			"Content-Type": mime.get(extname(file)) ?? "application/octet-stream",
		});
		if (file === resolve(root, "examples/index.html")) {
			res.end(
				readFileSync(file, "utf8").replace(
					"data-guide ",
					"data-guide data-companion ",
				),
			);
		} else res.end(readFileSync(file));
	} catch {
		if (!res.headersSent) stop(res, 500);
		else res.end();
	}
}).listen(port, "127.0.0.1", () =>
	console.log("HoBo live examples at " + origin + "/HoBo/examples/"),
);
