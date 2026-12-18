import {
	checkoutRepo,
	journey,
	ownerFactory,
	type GithubStep,
} from "./github-journey.mts";
import { inventory } from "./github-inventory.mts";
import { parseTarget } from "./github-target.mts";
import { randomBytes } from "node:crypto";
import { readdirSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import { resolve } from "node:path";
import { isJsonObject } from "../../../../apps/cli/dist/json.js";
import {
	type RelayRecovery,
	type RelayResult,
	recoverRelay,
} from "./adapter.mts";
import { broker, fields } from "./forms.mts";
import { observe } from "./observe.mts";
import { journal, recovery } from "./recover.mts";

const types: Record<string, string> = {
	js: "text/javascript",
	css: "text/css",
	svg: "image/svg+xml",
	webp: "image/webp",
	woff2: "font/woff2",
};
export function service(options: {
	host: string;
	cwd: string;
	revision: string;
	record: string;
	repo?: string;
	existingApp?: boolean;
	inventory?: Parameters<typeof journey>[0]["inventory"];
	github?: ReturnType<typeof journey>;
	inspect?: typeof observe;
	adapter?: (input: RelayRecovery) => Promise<RelayResult>;
}) {
	const { host, cwd, revision, record } = options;
	if (!/^[a-z0-9-]+--[1-9][0-9]{0,4}--preview\.chatgpt\.site$/.test(host))
		throw new Error("Private preview host required");
	const origin = "https://" + host;
	const controller = new AbortController();
	const forms = broker(revision, controller.signal);
	const task = recovery({
		revision,
		inspect: options.inspect ?? observe,
		log: journal(record),
		run: async (mode, signal, beforeMutation) => {
			try {
				return await (options.adapter ?? recoverRelay)({
					cwd,
					revision,
					signal,
					mode,
					beforeMutation,
					confirmInstallation: () => github.confirm(),
					verifiedField: github.verifiedField,
					request: async (method, params) => {
						const reply = await forms.request(method, params);
						if (
							mode === "deploy" &&
							isJsonObject(reply) &&
							reply.action === "accept" &&
							isJsonObject(reply.content) &&
							reply.content.approved === true
						)
							task.progress("deploying");
						return reply;
					},
				});
			} finally {
				if (mode !== "probe") forms.close();
			}
		},
	});
	const github =
		options.github ??
		journey({
			repo: options.repo,
			existingApp: options.existingApp,
			inventory: options.inventory,
			origin,
			record,
			revision,
			owner: ownerFactory(cwd, revision, controller.signal),
			signal: controller.signal,
			ready: () => task.view().remote?.ready === true,
		});
	const dist = resolve(import.meta.dirname, "../dist");
	const assets = new Map(
		readdirSync(dist).map((file) => [
			"/" + file,
			{
				type: types[file.split(".").pop() ?? ""],
				content: readFileSync(resolve(dist, file)),
			},
		]),
	);
	const local = randomBytes(32).toString("hex");
	const headers = {
		"cache-control": "private, no-store, max-age=0",
		"referrer-policy": "no-referrer",
		"x-content-type-options": "nosniff",
		"cross-origin-resource-policy": "same-origin",
		vary: "Sec-Fetch-Dest",
	};
	let retryAfter = 0,
		githubAfter = 0;
	const http = createServer(
		{ requestTimeout: 15000, headersTimeout: 8000 },
		async (req, res) => {
			const end = (status: number, data?: object) =>
				res
					.writeHead(status, { ...headers, "content-type": "application/json" })
					.end(data ? JSON.stringify(data) : "");
			try {
				const h = req.headersDistinct,
					forwarded = h["x-forwarded-host"],
					scheme = h["x-forwarded-proto"],
					url = req.url ?? "";
				if (
					h.host?.length !== 1 ||
					(forwarded
						? forwarded.length !== 1 || forwarded[0] !== host
						: h.host[0] !== host) ||
					(scheme && (scheme.length !== 1 || scheme[0] !== "https"))
				)
					return end(421);
				if (req.method === "GET") {
					const path = url.split("?")[0] ?? "";
					if (path === "/github/callback") {
						const cookies = (req.headers.cookie ?? "")
							.split(";")
							.map((x) => x.trim())
							.filter((x) => x.startsWith("__Host-github-setup="));
						const browser =
							cookies.length === 1
								? cookies[0].slice("__Host-github-setup=".length)
								: "";
						const accepted = await github.callback(
							new URL(url, origin).searchParams,
							browser,
						);
						if (accepted) void task.check(true);
						return res
							.writeHead(303, {
								...headers,
								location: "/open",
								"content-security-policy":
									"default-src 'none'; frame-ancestors 'none'",
								...(accepted
									? {
											"set-cookie":
												"__Host-github-setup=; Path=/; Max-Age=0; HttpOnly; Secure; SameSite=Lax",
										}
									: {}),
							})
							.end();
					}
					if (path === "/" || path === "/open") {
						const frame =
							path === "/" &&
							["iframe", "frame"].includes(req.headers["sec-fetch-dest"] ?? "");
						const parents = frame
							? "https://chatgpt.com https://*.chatgpt.com https://chat.openai.com https://*.openai.com"
							: "'none'";
						const csp =
							"default-src 'none'; img-src 'self' data:; script-src 'self'; style-src 'self'; font-src 'self'; connect-src 'self'; form-action https://github.com; base-uri 'none'; frame-ancestors " +
							parents;
						return res
							.writeHead(200, {
								...headers,
								"cross-origin-resource-policy": "cross-origin",
								"content-type": "text/html;charset=utf-8",
								"content-security-policy": csp,
							})
							.end(
								'<!doctype html><html lang="en"><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>CI relay · Private setup</title><link rel="stylesheet" href="/app.css"><body><main id="root" data-channel="' +
									(frame ? local : "external") +
									'">Checking the CI relay…</main><script src="/app.js" type="module"></script></body></html>',
							);
					}
					const asset = assets.get(url);
					if (asset?.type)
						return res
							.writeHead(200, { ...headers, "content-type": asset.type })
							.end(asset.content);
					return end(path === "/favicon.ico" ? 204 : 404);
				}
				if (
					req.method !== "POST" ||
					![
						"/state",
						"/check",
						"/exchange",
						"/github",
						"/github/target",
					].includes(url)
				)
					return end(404);
				if (
					h.origin?.length !== 1 ||
					h.origin[0] !== origin ||
					h["content-type"]?.length !== 1 ||
					h["content-type"][0] !== "application/json" ||
					h["x-relay-request"]?.length !== 1 ||
					(h["sec-fetch-site"] &&
						req.headers["sec-fetch-site"] !== "same-origin")
				)
					return end(403);
				const channel = h["x-relay-request"][0];
				if (channel !== local && channel !== "external") return end(409);
				let size = 0;
				const chunks: Buffer[] = [];
				for await (const chunk of req) {
					size += chunk.length;
					if (size > 70000) return end(413);
					chunks.push(chunk);
				}
				const body: unknown = JSON.parse(
					Buffer.concat(chunks).toString("utf8"),
				);
				if (!isJsonObject(body)) return end(400);
				if (url === "/github/target") {
					if (channel !== local) return end(403);
					const target = parseTarget(body.target);
					if (
						!target ||
						Object.keys(body).length !== 2 ||
						typeof body.selection !== "string"
					)
						return end(400);
					if (
						forms.state(false) ||
						!["waiting", "ready", "unavailable"].includes(task.view().phase) ||
						!github.select(target, body.selection)
					)
						return end(409);
					githubAfter = Date.now() + 3000;
					void github.inspect();
					return end(200, { github: github.get() });
				}
				if (url === "/github") {
					const step = body.step;
					if (
						Object.keys(body).length !== 2 ||
						typeof step !== "string" ||
						![
							"check",
							"review",
							"create",
							"install",
							"authorize",
							"cancel",
						].includes(step)
					)
						return end(400);
					if (body.selection !== github.get().selection) return end(409);
					if (
						step !== "check" &&
						(channel !== "external" ||
							forms.state(false) ||
							!["waiting", "ready"].includes(task.view().phase))
					)
						return end(409);
					if (step === "check" && Date.now() < githubAfter)
						return end(200, { github: github.get() });
					githubAfter = Date.now() + 3000;
					const handoff = await github.inspect(step as GithubStep);
					if (handoff?.kind === "manifest") {
						res.setHeader(
							"set-cookie",
							"__Host-github-setup=" +
								handoff.browser +
								"; Path=/; Max-Age=600; HttpOnly; Secure; SameSite=Lax",
						);
						return end(200, {
							kind: "manifest",
							url: handoff.url,
							manifest: handoff.manifest,
						});
					}
					return end(200, handoff ?? { github: github.get() });
				}
				if (url === "/exchange") {
					const reply = forms.exchange(body);
					return reply ? end(200, { reply }) : end(410);
				}
				if (Object.keys(body).length) return end(400);
				if (url === "/check" && Date.now() >= retryAfter) {
					retryAfter = Date.now() + 3000;
					void task.check(true);
					void github.inspect();
				}
				const view = task.view();
				return end(200, {
					...view,
					github: github.get(),
					fields: fields(view.pending),
					channel: forms.state(channel === local),
				});
			} catch {
				return end(400);
			}
		},
	);
	const timer = setInterval(() => {
		forms.tick();
		github.tick();
		void task.check();
	}, 1000);
	http.once("close", () => {
		clearInterval(timer);
		task.close();
		controller.abort();
	});
	http.once("listening", () => {
		github.tick();
		void task.check();
	});
	return http;
}
if (import.meta.main) {
	const [cwd, revision, record] = process.argv.slice(2);
	if (!cwd || !revision || !record)
		throw new Error(
			"Expected relay checkout, pinned SHA and private journal path",
		);
	service({
		cwd,
		inventory,
		revision,
		record,
		host: process.env.CODEX_PREVIEW_HOST ?? "",
		repo: await checkoutRepo(cwd),
		existingApp: process.argv.includes("--existing-app"),
	}).listen(Number(process.env.PORT), "0.0.0.0");
}
