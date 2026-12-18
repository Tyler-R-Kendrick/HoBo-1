/* oxlint-disable anti-slop/no-unsafe-dictionary-type, anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-conditional-empty-object-spread -- SAFETY: tests read the controlled OpenAPI JSON the server returns and pass an optional mount. */
/**
 * The `/v1/cd/` mount. The control API stays free of a
 * build-time dependency on `@hobo/cd`: it mounts any handler with the
 * delivery-feed shape (`pathPrefix`, `handle(request, signal)`), which
 * `createCdControlApi` from `@hobo/cd/service` satisfies. These tests pin the
 * HTTP adaptation: method, path+query, lower-cased headers and raw body go in
 * unchanged; status, headers and JSON or streamed bodies come out unchanged; a
 * client disconnect aborts the handler; the CD OpenAPI paths are merged into
 * `/v1/openapi.json`; and without a mount `/v1/cd/` is a plain 404.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { request as httpRequest, type OutgoingHttpHeaders } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createRuntimeLocalEventStore } from "@hobo/runtime-local";
import { afterEach, describe, expect, it } from "vitest";
import {
	createReleaseActionEndpoint,
	createReleaseActionService,
	type ReleaseActionPorts,
} from "../../../cd/core/src/service/release-actions.js";
import actions from "../contracts/pacts/control-api-cd-actions.pact.json" with {
	type: "json",
};

import {
	type CdActionMount,
	type CdHttpMount,
	type CdHttpRequest,
	type CdHttpResponse,
	type ControlApiServer,
	createControlApiServer,
} from "../src/index.js";

const journals: ReturnType<typeof createRuntimeLocalEventStore>[] = [];
const temps: string[] = [];
const servers: ControlApiServer[] = [];

afterEach(async () => {
	for (const s of servers.splice(0)) await s.close();
	for (const journal of journals.splice(0)) journal.close();
	for (const d of temps.splice(0)) rmSync(d, { recursive: true, force: true });
});

async function start(
	cd?: CdHttpMount,
	cdActions?: CdActionMount,
): Promise<ControlApiServer> {
	const hoboHome = mkdtempSync(join(tmpdir(), "hobo-capi-cd-"));
	temps.push(hoboHome);
	const server = await createControlApiServer({
		hoboHome,
		port: 0,
		...(cd ? { cd } : {}),
		...(cdActions ? { cdActions } : undefined),
	});
	servers.push(server);
	return server;
}

const encoder = new TextEncoder();

function recordingMount(
	respond: (req: CdHttpRequest, signal: AbortSignal) => Promise<CdHttpResponse>,
) {
	const seen: CdHttpRequest[] = [];
	const mount: CdHttpMount = {
		pathPrefix: "/v1/cd/",
		async handle(req, signal) {
			seen.push(req);
			return respond(req, signal);
		},
		openapi: () => ({
			openapi: "3.1.0",
			paths: { "/v1/cd/camps": { get: { summary: "Camp inventory" } } },
			components: { schemas: { CampList: { type: "object" } } },
		}),
	};
	return { mount, seen };
}

describe("control-api /v1/cd/ mount", () => {
	it("passes method, path with query, headers and raw body through; returns status, headers and body", async () => {
		const { mount, seen } = recordingMount(async () => ({
			status: 201,
			headers: {
				"content-type": "application/json; charset=utf-8",
				"x-cd": "yes",
			},
			body: encoder.encode(JSON.stringify({ ok: true, value: { id: "x" } })),
		}));
		const server = await start(mount);
		const res = await fetch(`${server.url}/v1/cd/leases?camp=eu-1`, {
			method: "POST",
			headers: {
				"content-type": "application/json",
				DPoP: "proof",
				Authorization: "DPoP svid",
			},
			body: JSON.stringify({ campId: "eu-1" }),
		});
		expect(res.status).toBe(201);
		expect(res.headers.get("x-cd")).toBe("yes");
		expect(await res.json()).toEqual({ ok: true, value: { id: "x" } });
		expect(seen).toHaveLength(1);
		expect(seen[0]?.method).toBe("POST");
		expect(seen[0]?.path).toBe("/v1/cd/leases?camp=eu-1");
		expect(seen[0]?.headers.dpop).toBe("proof");
		expect(seen[0]?.headers.authorization).toBe("DPoP svid");
		expect(new TextDecoder().decode(seen[0]?.body)).toBe(
			JSON.stringify({ campId: "eu-1" }),
		);
	});

	it("streams an async-iterable body (SSE) chunk by chunk", async () => {
		const { mount } = recordingMount(async () => ({
			status: 200,
			headers: { "content-type": "text/event-stream; charset=utf-8" },
			body: (async function* () {
				yield encoder.encode("id: 1\nevent: freight.Recorded\ndata: {}\n\n");
				await new Promise((r) => setTimeout(r, 10));
				yield encoder.encode("event: end\ndata: {}\n\n");
			})(),
		}));
		const server = await start(mount);
		const res = await fetch(`${server.url}/v1/cd/stream`, {
			headers: { "Last-Event-ID": "0" },
		});
		expect(res.headers.get("content-type")).toMatch(/text\/event-stream/);
		const body = await res.text();
		expect(body).toContain("event: freight.Recorded");
		expect(body).toContain("event: end");
	});

	it("aborts the handler's signal when the client disconnects", async () => {
		let aborted: Promise<void> = Promise.resolve();
		const { mount } = recordingMount(async (_req, signal) => {
			aborted = new Promise<void>((resolve) =>
				signal.addEventListener("abort", () => resolve(), { once: true }),
			);
			return {
				status: 200,
				headers: { "content-type": "text/event-stream" },
				body: (async function* () {
					yield encoder.encode(": open\n\n");
					while (!signal.aborted) await new Promise((r) => setTimeout(r, 5));
				})(),
			};
		});
		const server = await start(mount);
		await new Promise<void>((resolve) => {
			const req = httpRequest(`${server.url}/v1/cd/stream`, (res) => {
				res.once("data", () => {
					req.destroy();
					resolve();
				});
			});
			req.end();
		});
		await expect(
			Promise.race([
				aborted.then(() => "aborted"),
				new Promise((r) => setTimeout(() => r("timeout"), 2_000)),
			]),
		).resolves.toBe("aborted");
	});

	it("a stream that fails after headers are sent ends the response instead of crashing the server", async () => {
		const { mount } = recordingMount(async () => ({
			status: 200,
			headers: { "content-type": "text/event-stream" },
			body: (async function* () {
				yield encoder.encode("id: 1\nevent: x\ndata: {}\n\n");
				throw new Error("journal lost");
			})(),
		}));
		const server = await start(mount);
		const body = await (await fetch(`${server.url}/v1/cd/stream`)).text();
		expect(body).toContain("id: 1");
		expect((await fetch(`${server.url}/health`)).status).toBe(200);
	});

	it("refuses an oversized body with 413 before calling the handler", async () => {
		const { mount, seen } = recordingMount(async () => ({
			status: 200,
			headers: {},
			body: new Uint8Array(),
		}));
		const server = await start(mount);
		const res = await fetch(`${server.url}/v1/cd/observations`, {
			method: "POST",
			headers: { "content-type": "application/json" },
			body: "x".repeat(8 * 1024 * 1024 + 1),
		});
		expect(res.status).toBe(413);
		expect(seen).toHaveLength(0);
	});

	it("a handler that throws becomes a 500 envelope, not a dropped connection", async () => {
		const { mount } = recordingMount(async () => {
			throw new Error("boom");
		});
		const server = await start(mount);
		const res = await fetch(`${server.url}/v1/cd/camps`);
		expect(res.status).toBe(500);
		expect(await res.json()).toMatchObject({ ok: false, code: "internal" });
	});

	it("merges the CD OpenAPI paths and schemas into /v1/openapi.json", async () => {
		const { mount } = recordingMount(async () => ({
			status: 200,
			headers: {},
			body: new Uint8Array(),
		}));
		const server = await start(mount);
		const doc = (await (
			await fetch(`${server.url}/v1/openapi.json`)
		).json()) as {
			paths: Record<string, unknown>;
			components?: { schemas?: Record<string, unknown> };
		};
		expect(doc.paths["/v1/cd/camps"]).toEqual({
			get: { summary: "Camp inventory" },
		});
		expect(doc.paths["/v1/station/status"]).toBeDefined();
		expect(doc.components?.schemas?.CampList).toEqual({ type: "object" });
	});

	it("without a CD mount, /v1/cd/ is a 404 and the OpenAPI has no CD paths", async () => {
		const server = await start();
		const res = await fetch(`${server.url}/v1/cd/camps`);
		expect(res.status).toBe(404);
		const doc = (await (
			await fetch(`${server.url}/v1/openapi.json`)
		).json()) as { paths: Record<string, unknown> };
		expect(Object.keys(doc.paths).some((p) => p.startsWith("/v1/cd/"))).toBe(
			false,
		);
	});
});

const fixtureHeaders = {
	"content-type": "application/json",
	authorization: "Bearer fixture",
};
const commandPath = "/v1/cd/actions/execute";
const execution = actions.interactions.find(
	(item) => item.request.path === commandPath,
);
const payload = JSON.stringify(execution?.request.body);
const providerEvidence = `sha256:${"d".repeat(64)}` as const;
const origin = "https://review.example.test";

function fixture() {
	const dataDir = mkdtempSync(join(tmpdir(), "hobo-cd-command-"));
	temps.push(dataDir);
	const journal = createRuntimeLocalEventStore({ dataDir });
	journals.push(journal);
	const invoked: string[] = [];
	const writes: string[] = [];
	const ports: ReleaseActionPorts = {
		tenant: "north",
		journal,
		async role(_principal, scope) {
			if (scope.app === "denied") return undefined;
			if (scope.verb === "approve" || scope.verb === "reject")
				return "approver";
			if (scope.verb === "propose" || scope.verb === "adopt")
				return "proposal-agent";
			if (scope.verb === "resolve-uncertain" || scope.verb === "recover")
				return "incident-operator";
			return "executor";
		},
		async current({ app, subjectId, verb }) {
			if (app === "hidden") return undefined;
			if (app === "offline") throw new Error("raw-private-message");
			return {
				tenant: "north",
				app,
				subjectId,
				version: 3,
				generation: 1,
				planDigest: `sha256:${"a".repeat(64)}`,
				targetId: `sha256:${"c".repeat(64)}`,
				stepId: "web",
				expiresAt: 1910000000000,
				proposer: { kind: "user", id: "requester" },
				state:
					verb === "resolve-uncertain"
						? "uncertain"
						: verb === "retry"
							? "retryable"
							: verb === "resume"
								? "paused"
								: "ready",
				retrySafe: true,
			};
		},
		async authorize(request) {
			return request.app === "blocked"
				? { allowed: false, reason: "INCOMPATIBLE" }
				: { allowed: true, reason: "AUTHORIZED" };
		},
		async providerEvidence() {
			return { status: "accepted", evidenceDigest: providerEvidence };
		},
		sources: {
			async inspect() {
				return { ok: true, value: [providerEvidence] };
			},
		},
		releases: {
			async adopt() {
				return { ok: true, value: [providerEvidence] };
			},
		},
		decisions: {
			async review() {
				return { ok: true, value: [providerEvidence] };
			},
		},
		controller: {
			async dispatch(command) {
				writes.push(command.operationId);
				return { ok: true, value: [providerEvidence] };
			},
		},
	};
	let at = 1800000000000;
	const now = () => at;
	function mount(): CdActionMount {
		const service = createReleaseActionService(ports);
		return {
			tenant: ports.tenant,
			origin,
			now,
			endpoint: createReleaseActionEndpoint(
				{
					async dispatch(request, context) {
						invoked.push(request.verb);
						return service.dispatch(request, context);
					},
				},
				now,
			),
			async authenticate({ kind, value }) {
				const principal = {
					kind: "user",
					id: value === "Bearer another" ? "other" : "operator",
				} as const;
				if (kind === "cookie" && value === "session=fixture")
					return {
						kind,
						tenant: "north",
						audience: "cd-operator",
						principal,
						async verifyCsrf(token) {
							return token === "current";
						},
					};
				if (
					kind !== "bearer" ||
					!["Bearer fixture", "Bearer another", "Bearer foreign"].includes(
						value,
					)
				)
					return undefined;
				return {
					kind,
					audience: "cd-operator",
					tenant: value === "Bearer foreign" ? "other" : "north",
					principal,
				};
			},
		};
	}
	return {
		mount,
		invoked,
		writes,
		advance() {
			at += 60000;
		},
	};
}

function post(
	base: string,
	path = commandPath,
	body = payload,
	headers: HeadersInit = fixtureHeaders,
) {
	return fetch(base + path, { method: "POST", headers, body });
}

function streamed(
	base: string,
	headers: OutgoingHttpHeaders,
	chunks: string[],
) {
	return new Promise<number | undefined>((resolve, reject) => {
		const client = httpRequest(
			base + commandPath,
			{ method: "POST", headers },
			(res) => {
				res.resume();
				res.on("end", () => resolve(res.statusCode));
			},
		);
		client.on("error", reject);
		for (const chunk of chunks) client.write(chunk);
		client.end();
	});
}

describe("authenticated CD commands", () => {
	it("serves the action Pact through the typed endpoint and publishes the shared schemas alongside reads", async () => {
		const f = fixture();
		const read = recordingMount(async () => ({
			status: 200,
			headers: {},
			body: encoder.encode("{}"),
		}));
		const { url } = await start(read.mount, f.mount());
		for (const { request, response } of actions.interactions) {
			const res = await post(url, request.path, JSON.stringify(request.body), {
				...request.headers,
				authorization: fixtureHeaders.authorization,
			});
			expect(res.status, request.path).toBe(response.status);
			for (const [key, value] of Object.entries(response.headers))
				expect(res.headers.get(key)).toBe(value);
			expect(res.headers.has("access-control-allow-origin")).toBe(false);
			const content = await res.text();
			expect(content).not.toContain("raw-private-message");
			expect(JSON.parse(content)).toMatchObject(response.body);
		}
		expect(new Set(f.invoked).size).toBe(11);
		expect(read.seen).toHaveLength(0);
		expect((await fetch(`${url}/v1/cd/releases`)).status).toBe(200);
		expect(read.seen).toHaveLength(1);
		const doc = await (await fetch(`${url}/v1/openapi.json`)).json();
		expect(doc).toMatchObject({
			openapi: "3.1.0",
			paths: {
				"/v1/cd/actions/{verb}": { post: { operationId: "releaseAction" } },
				"/v1/cd/camps": {},
			},
			components: {
				schemas: {
					ReleaseActionRequest: {},
					ReleaseActionResponse: {},
					CampList: {},
				},
			},
		});
	});

	it("keeps malformed, spoofed, unscoped and oversized traffic out of both services", async () => {
		const f = fixture();
		const read = recordingMount(async () => ({
			status: 200,
			headers: {},
			body: new Uint8Array(),
		}));
		const missing = await start(read.mount);
		expect((await post(missing.url)).status).toBe(404);
		const { url } = await start(read.mount, f.mount());
		for (const [name, value, status] of [
			["authorization", "Bearer feed", 401],
			["authorization", "Bearer foreign", 403],
			["x-forwarded-host", "fake.invalid", 403],
			["x-hobo-principal", "admin", 403],
			["content-type", "text/plain", 415],
			["content-encoding", "gzip", 415],
			["origin", "https://foreign.example", 403],
		] as const)
			expect(
				(
					await post(url, commandPath, payload, {
						...fixtureHeaders,
						[name]: value,
					})
				).status,
			).toBe(status);
		expect((await fetch(url + commandPath)).status).toBe(405);
		for (const path of [
			`${commandPath}?tenant=foreign`,
			"/v1/cd/actions/%65xecute",
			"/v1/cd/actions%2Fexecute",
			"/v1/cd/%61ctions/execute",
			"/v1/cd/actions//execute",
			"/v1/cd/actions/retry",
		])
			expect((await post(url, path)).status, path).toBe(400);
		for (const body of [
			"{}",
			payload.replace('"v":1', '"v":1,"v":1'),
			payload.replace('"v":1', '"v":1,"tenant":"other"'),
		])
			expect((await post(url, commandPath, body)).status).toBe(400);
		expect(
			await streamed(url, fixtureHeaders, [" ".repeat(65536), payload]),
		).toBe(413);
		expect((await post(url, commandPath, payload.padEnd(65537))).status).toBe(
			413,
		);
		expect(read.seen).toHaveLength(0);
		expect(f.invoked).toEqual([]);
		expect((await post(url, commandPath, payload.padEnd(65536))).status).toBe(
			202,
		);
	});

	it("requires both a trusted origin and a current cookie CSRF proof; quotas are scoped to a principal", async () => {
		const f = fixture();
		const { url } = await start(undefined, {
			...f.mount(),
			requestsPerMinute: 2,
		});
		const headers = {
			"content-type": "application/json",
			cookie: "session=fixture",
			host: "review.example.test",
			origin,
			"x-csrf-token": "current",
		};
		expect(
			await streamed(url, { ...headers, origin: "https://wrong.invalid" }, [
				payload,
			]),
		).toBe(403);
		expect(
			await streamed(url, { ...headers, "x-csrf-token": "stale" }, [payload]),
		).toBe(403);
		expect(f.invoked).toEqual([]);
		expect(await streamed(url, headers, [payload])).toBe(202);
		expect((await post(url)).status).toBe(429);
		expect(
			(
				await post(
					url,
					commandPath,
					payload.replace("for-execute", "for-another"),
					{ ...fixtureHeaders, authorization: "Bearer another" },
				)
			).status,
		).toBe(202);
		f.advance();
		expect((await post(url)).status).toBe(202);
	});

	it("aborts before parsing, expires a blocked resolver, and reopens an accepted operation without a second provider write", async () => {
		const f = fixture();
		const mount = f.mount();
		let interrupted = () => {};
		const stopped = new Promise<void>((resolve) => {
			interrupted = resolve;
		});
		const before = await start(undefined, {
			...mount,
			authenticate: async (input, signal) => {
				signal.addEventListener("abort", interrupted, { once: true });
				client.destroy();
				return mount.authenticate(input, signal);
			},
		});
		const client = httpRequest(before.url + commandPath, {
			method: "POST",
			headers: fixtureHeaders,
		});
		client.on("error", () => client.destroy());
		client.write("{");
		await stopped;
		expect(f.invoked).toEqual([]);
		const stalled = await start(undefined, {
			...mount,
			timeoutMs: 40,
			authenticate: async (_input, signal) =>
				new Promise<undefined>((resolve) =>
					signal.addEventListener("abort", () => resolve(undefined), {
						once: true,
					}),
				),
		});
		expect((await post(stalled.url)).status).toBe(503);
		expect(f.invoked).toEqual([]);
		let accepted = () => {};
		const lost = new Promise<void>((resolve) => {
			accepted = resolve;
		});
		const after = await start(undefined, {
			...mount,
			endpoint: {
				...mount.endpoint,
				async invoke(verb, body, ctx) {
					const response = await mount.endpoint.invoke(verb, body, ctx);
					ctx.signal.addEventListener("abort", accepted, { once: true });
					sender.destroy();
					await lost;
					return response;
				},
			},
		});
		const sender = httpRequest(after.url + commandPath, {
			method: "POST",
			headers: fixtureHeaders,
		});
		sender.on("error", () => sender.destroy());
		sender.end(payload);
		await lost;
		const retry = await start(undefined, f.mount());
		const response = await post(retry.url);
		expect(response.status).toBe(202);
		expect(await response.json()).toMatchObject({ operationId: f.writes[0] });
		expect(f.writes).toHaveLength(1);
	});
});
