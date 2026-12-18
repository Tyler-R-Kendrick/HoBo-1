import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtempDisposable } from "node:fs/promises";
import { createServer, get, type Server } from "node:http";
import { createServer as createTlsServer, get as getSecure } from "node:https";
import { connect } from "node:net";
import { networkInterfaces, tmpdir } from "node:os";
import { join } from "node:path";
import { createInterface } from "node:readline";
import { text } from "node:stream/consumers";
import { test } from "node:test";
import { generate } from "selfsigned";
import { createRelayMcpOauth } from "../../../../packages/internal/providers/ci/gh-actions/src/relay-mcp-oauth.ts";
import { next } from "../scripts/route.mts";

async function listen(server: Server | ReturnType<typeof createTlsServer>) {
	server.listen(0, "127.0.0.1");
	await once(server, "listening");
	const address = server.address();
	assert(address instanceof Object);
	return address.port;
}

async function availablePort() {
	await using reservation = createServer();
	return await listen(reservation);
}

function relay(publicOrigin: string) {
	return createRelayMcpOauth({
		publicOrigin,
		clientId: "test",
		clientSecret: "inert",
		sealingKey: randomBytes(32),
		ownerLogin: {
			async signIn(user) {
				assert(user === "synthetic");
				return { accountId: "example", github: { id: 1, login: "owner" } };
			},
			async recheck() {
				return undefined;
			},
			accountCredential: () => "inert",
		},
		fetch: async (url, request) => {
			assert(String(url) === "https://github.com/login/oauth/access_token");
			assert(
				new URLSearchParams(String(request?.body)).get("code") === "synthetic",
			);
			return Response.json({ access_token: "synthetic", token_type: "bearer" });
		},
	});
}

async function approve(oauth: ReturnType<typeof relay>, authorize: URL) {
	const page = await oauth.handle(new Request(authorize));
	assert(page?.ok, "HoBo refused the registered callback");
	const consent = /name="consent" value="([^"]+)"/u.exec(
		await page.text(),
	)?.[1];
	assert(consent);
	const signIn = await oauth.handle(
		new Request(authorize, {
			method: "POST",
			headers: { origin: authorize.origin },
			body: new URLSearchParams({ consent, decision: "allow" }),
		}),
	);
	assert(signIn?.status === 303);
	const cookie = signIn.headers.get("set-cookie")?.split(";")[0];
	const github = URL.parse(signIn.headers.get("location") ?? "");
	assert(github?.origin === "https://github.com");
	const state = github.searchParams.get("state");
	assert(cookie && state);
	const callback = new URL("/oauth/callback", authorize);
	assert(github.searchParams.get("redirect_uri") === callback.href);
	callback.search = new URLSearchParams({
		state,
		code: "synthetic",
	}).toString();
	const result = await oauth.handle(
		new Request(callback, { headers: { cookie } }),
	);
	assert(result?.status === 303);
	const redirect = URL.parse(result.headers.get("location") ?? "");
	assert(redirect);
	assert(
		redirect.searchParams.has("code") && authorize.searchParams.has("state"),
	);
	assert(
		redirect.searchParams.get("state") === authorize.searchParams.get("state"),
	);
	return redirect;
}

function localInterface() {
	const address = Object.values(networkInterfaces())
		.flat()
		.find((x) => x?.family === "IPv4" && !x.internal);
	assert(address, "This check requires a non-loopback IPv4 interface");
	return address.address;
}

function serve(
	server: Server,
	origin: string,
	oauth: ReturnType<typeof relay>,
) {
	let registered = false;
	let exchanged = false;
	server.on("request", async (req, res) => {
		try {
			if (req.url === "/mcp") {
				res
					.writeHead(401, {
						"www-authenticate": `Bearer resource_metadata="${origin}/.well-known/oauth-protected-resource/mcp"`,
					})
					.end();
				return;
			}
			const request = new Request(origin + req.url, {
				method: req.method ?? "GET",
				headers: { "content-type": req.headers["content-type"] ?? "" },
				...(req.method === "POST" ? { body: await text(req) } : {}),
			});
			const response = await oauth.handle(request);
			assert(response);
			if (req.url === "/oauth/register") registered = response.status === 201;
			if (req.url === "/oauth/token" && response.ok) {
				exchanged = true;
				const inert = {
					access_token: "inert",
					token_type: "Bearer",
					expires_in: 60,
				};
				res
					.writeHead(200, { "content-type": "application/json" })
					.end(JSON.stringify(inert));
				return;
			}
			res
				.writeHead(response.status, Object.fromEntries(response.headers))
				.end(await response.text());
		} catch {
			res.writeHead(500).end();
		}
	});

	return () => {
		assert(registered, "Missing successful client registration");
		assert(exchanged, "Missing successful PKCE exchange");
	};
}

async function expectLoopbackOnly(port: number) {
	const socket = connect({
		host: localInterface(),
		port,
		signal: AbortSignal.timeout(3000),
	});
	try {
		await assert.rejects(once(socket, "connect"), { code: "ECONNREFUSED" });
	} finally {
		socket.destroy();
	}
}

async function deliver(host: string, port: number, redirect: URL) {
	const request = get({
		host,
		port,
		path: redirect.pathname + redirect.search,
		agent: false,
		signal: AbortSignal.timeout(3000),
	});
	const [response] = await once(request, "response");
	response.resume();
	assert(response.statusCode === 200, "Listener rejected the callback");
}

async function throughPreview(port: number, redirect: URL) {
	const tls = await generate(
		[{ name: "commonName", value: redirect.hostname }],
		{
			algorithm: "sha256",
			keySize: 2048,
			extensions: [
				{
					name: "subjectAltName",
					altNames: [{ type: 2, value: redirect.hostname }],
				},
			],
		},
	);
	const path = redirect.pathname + redirect.search;
	let forwards = 0;
	await using edge = createTlsServer(
		{ cert: tls.cert, key: tls.private },
		async (request, response) => {
			if (request.headers["x-fixture-owner"] !== "present") {
				response.writeHead(403).end();
				return;
			}
			if (request.headers.host !== redirect.host || request.url !== path) {
				response.writeHead(400).end();
				return;
			}
			try {
				forwards++;
				await deliver(
					localInterface(),
					port,
					new URL(request.url, redirect.origin),
				);
				response.writeHead(200).end();
			} catch {
				response.writeHead(502).end();
			}
		},
	);
	const localPort = await listen(edge);
	for (const owner of [false, true]) {
		const req = getSecure({
			hostname: "127.0.0.1",
			port: localPort,
			servername: redirect.hostname,
			ca: tls.cert,
			path,
			headers: {
				host: redirect.host,
				...(owner ? { "x-fixture-owner": "present" } : {}),
			},
			agent: false,
			signal: AbortSignal.timeout(5000),
		});
		const [res] = await once(req, "response");
		res.resume();
		assert.equal(res.statusCode, owner ? 200 : 403);
		assert.equal(forwards, owner ? 1 : 0);
	}
}

async function previewLogin(port: number, url: string) {
	const decision = await next({
		flow: "relay-mcp",
		cloudWeb: true,
		auth: "callback-unreachable",
		port,
		status: {
			environment_id: "fixture",
			observations_current: true,
			portals: [{ port, protocol: "http", url }],
		},
	});
	assert(decision.action === "preview_login" && decision.args);
	return decision.args;
}

async function check(hosted: boolean) {
	await using server = createServer();
	const origin = `http://127.0.0.1:${await listen(server)}`;
	const port = await availablePort();
	const oauth = relay(origin);
	const verifyExchange = serve(server, origin, oauth);
	await using home = await mkdtempDisposable(
		join(tmpdir(), "hobo-codex-oauth-"),
	);
	const preview = `https://fixture--${port}--preview.chatgpt.site`;
	const args = hosted
		? await previewLogin(port, preview)
		: [
				"mcp",
				"login",
				"hobo-relay",
				"--oauth-client-registration",
				"dcr",
				"-c",
				`mcp_oauth_callback_port=${port}`,
			];
	const child = spawn(
		"codex",
		[...args, "-c", `mcp_servers.hobo-relay.url="${origin}/mcp"`],
		{
			cwd: home.path,
			env: {
				PATH: process.env.PATH,
				HOME: home.path,
				CODEX_HOME: home.path,
				BROWSER: "/bin/true",
			},
			stdio: ["ignore", "pipe", "ignore"],
			timeout: 15_000,
		},
	);
	const closed = once(child, "close").catch(() => [null]);
	try {
		for await (const line of createInterface({ input: child.stdout })) {
			if (!line.startsWith(origin + "/oauth/authorize?")) continue;

			const authorize = URL.parse(line);
			assert(authorize);
			assert(authorize.searchParams.get("code_challenge_method") === "S256");
			const redirect = await approve(oauth, authorize);
			assert(
				redirect.pathname === "/callback" ||
					redirect.pathname.startsWith("/callback/"),
			);
			assert(
				hosted
					? redirect.origin === preview
					: redirect.origin === `http://127.0.0.1:${port}`,
				"Unexpected callback origin",
			);
			if (hosted) await throughPreview(port, redirect);
			else {
				await expectLoopbackOnly(port);
				await deliver("127.0.0.1", port, redirect);
			}
			break;
		}
		assert((await closed)[0] === 0, "Codex login failed");
		verifyExchange();
	} finally {
		child.kill();
		await closed;
	}
}

test("Codex refuses non-loopback connections by default and completes sign-in on localhost", () =>
	check(false));
test("The local HTTPS preview denies anonymous requests and forwards the owner callback to Codex", () =>
	check(true));
