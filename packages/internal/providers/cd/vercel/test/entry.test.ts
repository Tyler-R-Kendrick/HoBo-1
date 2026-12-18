/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion -- SAFETY: CdHost stubs exercise only handle(); other fields are never read. */
import { createServer, type Server } from "node:http";
import type { CdHost } from "@hobo/cli/cd-platform";
import { createMemorySecretsPort } from "@hobo/identity-core";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import { loadCdHost } from "../src/entry.js";
import {
	CdStoreBindingError,
	composeVercelCdHost,
	createCdHttpEntry,
	holderIdOf,
	incomingRequestPath,
	journalFleetEnvProvisioned,
	memoizedCdHost,
	parseCdStoreCoordinates,
	readCdStoreCoordinates,
	topologyFilesOf,
} from "../src/index.js";

import { releaseFixture, releaseId } from "./release-dashboard-fixture.js";

const servers: Server[] = [];
afterEach(async () => {
	for (const server of servers.splice(0))
		await new Promise<void>((resolve) => server.close(() => resolve()));
});

async function serve(handler: ReturnType<typeof createCdHttpEntry>) {
	const server = createServer((req, res) => void handler(req, res));
	servers.push(server);
	await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
	const { port } = z.object({ port: z.number() }).parse(server.address());
	return `http://127.0.0.1:${port}`;
}

const failing = (code: string) => async (): Promise<CdHost> => {
	throw new CdStoreBindingError(code, "not today");
};

function withVercel<T>(value: string | undefined, run: () => T): T {
	const previous = process.env.VERCEL;
	if (value === undefined) delete process.env.VERCEL;
	else process.env.VERCEL = value;
	try {
		return run();
	} finally {
		if (previous === undefined) delete process.env.VERCEL;
		else process.env.VERCEL = previous;
	}
}

describe("the CD function's HTTP entry", () => {
	it("uses the original URL path when Vercel rewrites to the function", () => {
		const path = withVercel("1", () =>
			incomingRequestPath({
				url: "/api/cd",
				headers: {
					"x-vercel-original-url":
						"https://hobo-cd.vercel.app/v1/cd/freight?x=1",
				},
			} as never),
		);
		expect(path).toBe("/v1/cd/freight?x=1");
	});

	it("uses the invoke path of the /api/cd destination, keeping the query", () => {
		const path = withVercel("1", () =>
			incomingRequestPath({
				url: "/api/cd?x=1",
				headers: { "x-vercel-invoke-path": "/v1/cd/freight" },
			} as never),
		);
		expect(path).toBe("/v1/cd/freight?x=1");
		const probe = withVercel("1", () =>
			incomingRequestPath({
				url: "/api/cd",
				headers: { "x-vercel-invoke-path": "healthz" },
			} as never),
		);
		expect(probe).toBe("/healthz");
	});

	it("ignores Vercel path headers outside Vercel", () => {
		const original = withVercel(undefined, () =>
			incomingRequestPath({
				url: "/api/cd?x=1",
				headers: {
					"x-vercel-original-url": "https://spoofed.example/v1/cd/freight?x=1",
				},
			} as never),
		);
		expect(original).toBe("/api/cd?x=1");
		const invoke = withVercel(undefined, () =>
			incomingRequestPath({
				url: "/api/cd?x=1",
				headers: { "x-vercel-invoke-path": "/v1/cd/freight" },
			} as never),
		);
		expect(invoke).toBe("/api/cd?x=1");
		const otherValue = withVercel("0", () =>
			incomingRequestPath({
				url: "/api/cd",
				headers: { "x-vercel-invoke-path": "/readyz" },
			} as never),
		);
		expect(otherValue).toBe("/api/cd");
	});

	it("answers /healthz with the build's commit without composing CD", async () => {
		let composed = 0;
		const origin = await serve(
			createCdHttpEntry(
				async () => {
					composed += 1;
					throw new Error("must not compose");
				},
				{ commit: "abc123" },
			),
		);
		const res = await fetch(`${origin}/healthz`);
		expect(res.status).toBe(200);
		expect(await res.json()).toEqual({ ok: true, commit: "abc123" });
		expect(composed).toBe(0);
	});

	it("answers HEAD /healthz without composing CD", async () => {
		let composed = 0;
		const origin = await serve(
			createCdHttpEntry(
				async () => {
					composed += 1;
					throw new Error("must not compose");
				},
				{ commit: "abc123" },
			),
		);
		const head = await fetch(`${origin}/healthz`, { method: "HEAD" });
		expect(head.status).toBe(200);
		expect(composed).toBe(0);
		const get = await fetch(`${origin}/healthz`);
		expect(get.status).toBe(head.status);
		expect(await get.json()).toEqual({ ok: true, commit: "abc123" });
		expect(composed).toBe(0);
	});

	it("rejects non-GET probes by method before composing CD", async () => {
		let composed = 0;
		const origin = await serve(
			createCdHttpEntry(async () => {
				composed += 1;
				throw new Error("must not compose");
			}),
		);
		for (const method of ["POST", "PUT", "DELETE"] as const) {
			const health = await fetch(`${origin}/healthz`, { method });
			expect(health.status).toBe(405);
			expect(await health.json()).toMatchObject({
				ok: false,
				code: "cd-probe-method-not-allowed",
			});
			const ready = await fetch(`${origin}/readyz`, { method });
			expect(ready.status).toBe(405);
			expect(await ready.json()).toMatchObject({
				ok: false,
				code: "cd-probe-method-not-allowed",
			});
		}
		expect(composed).toBe(0);
	});

	it("says why it is not ready, by code, while CD cannot compose", async () => {
		const origin = await serve(
			createCdHttpEntry(failing("cd-store-binding-missing")),
		);
		const ready = await fetch(`${origin}/readyz`);
		expect(ready.status).toBe(503);
		expect(await ready.json()).toEqual({
			ready: false,
			started: false,
			code: "cd-store-binding-missing",
		});
		expect((await fetch(`${origin}/v1/cd/openapi.json`)).status).toBe(503);
	});

	it("hands /readyz to the composed host past the operator-read gate", async () => {
		let ready = false;
		const seen: string[] = [];
		const host: CdHost = {
			handle: async (request: { path: string }) => {
				seen.push(request.path);
				return {
					status: ready ? 200 : 503,
					headers: { "content-type": "application/json" },
					body: new TextEncoder().encode(
						JSON.stringify({ ok: ready, readiness: "composed" }),
					),
				};
			},
		} as never;
		const origin = await serve(
			createCdHttpEntry(async () => host, { operatorReads: "deny" }),
		);
		const notReady = await fetch(`${origin}/readyz`);
		expect(notReady.status).toBe(503);
		expect(await notReady.json()).toEqual({
			ok: false,
			readiness: "composed",
		});
		ready = true;
		const readyRes = await fetch(`${origin}/readyz`);
		expect(readyRes.status).toBe(200);
		expect(await readyRes.json()).toEqual({
			ok: true,
			readiness: "composed",
		});
		expect(seen).toEqual(["/readyz", "/readyz"]);
		const denied = await fetch(`${origin}/v1/cd/pipelines/main`);
		expect(denied.status).toBe(401);
		expect(seen).toEqual(["/readyz", "/readyz"]);
	});

	it("hands every other request to the CD mount", async () => {
		const seen: string[] = [];
		const host: CdHost = {
			handle: async (request: { path: string }) => {
				seen.push(request.path);
				return {
					status: 202,
					headers: { "content-type": "text/plain" },
					body: new TextEncoder().encode("ok"),
				};
			},
		} as never;
		const origin = await serve(createCdHttpEntry(async () => host));
		const res = await fetch(`${origin}/v1/cd/freight?x=1`);
		expect(res.status).toBe(202);
		expect(await res.text()).toBe("ok");
		expect(seen).toEqual(["/v1/cd/freight?x=1"]);
	});

	it("does not expose internal errors to HTTP clients", async () => {
		const secret = "fixture-sensitive-value";
		const host: CdHost = {
			handle: async () => {
				throw new Error(`provider failed with ${secret}`);
			},
		} as never;
		const origin = await serve(createCdHttpEntry(async () => host));
		const response = await fetch(`${origin}/v1/cd/freight`);
		expect(response.status).toBe(500);
		const body = await response.text();
		expect(body).not.toContain(secret);
		expect(JSON.parse(body)).toMatchObject({
			ok: false,
			code: "cd-serve-error",
		});
	});

	it("denies operator reads on the production entry", async () => {
		const host: CdHost = {
			handle: async () => ({
				status: 200,
				headers: {},
				body: new Uint8Array(),
			}),
		} as never;
		const origin = await serve(
			createCdHttpEntry(async () => host, { operatorReads: "deny" }),
		);
		const response = await fetch(`${origin}/v1/cd/pipelines/main`);
		expect(response.status).toBe(401);
		expect(await response.json()).toMatchObject({
			ok: false,
			code: "cd-operator-read-denied",
		});
	});

	it("denies operator reads by default", async () => {
		let handled = 0;
		const host: CdHost = {
			handle: async () => {
				handled += 1;
				return { status: 200, headers: {}, body: new Uint8Array() };
			},
		} as never;
		const origin = await serve(createCdHttpEntry(async () => host));
		const response = await fetch(`${origin}/v1/cd/pipelines/main`);
		expect(response.status).toBe(401);
		expect(await response.json()).toMatchObject({
			ok: false,
			code: "cd-operator-read-denied",
		});
		expect(handled).toBe(0);
	});

	it("renders pipeline topology from the existing operator projection", async () => {
		const paths: string[] = [];
		const host: CdHost = {
			handle: async (request: { path: string }) => {
				paths.push(request.path);
				return {
					status: 200,
					headers: {},
					body: new TextEncoder().encode(
						JSON.stringify({
							ok: true,
							value: {
								pipeline: { name: "shop" },
								nodes: [
									{
										name: "preview <eu>",
										edges: { fromSources: ["checkout"], fromNodes: [] },
										camps: [
											{
												campId: "shop/preview",
												freightId: "freight-19",
												setId: "set-42",
											},
										],
									},
									{
										name: "production",
										edges: { fromSources: [], fromNodes: ["preview <eu>"] },
										camps: [],
									},
								],
							},
						}),
					),
				};
			},
		} as never;
		const origin = await serve(
			createCdHttpEntry(async () => host, { operatorReads: "allow" }),
		);
		const empty = await fetch(`${origin}/v1/cd/dashboard`);
		expect(empty.status).toBe(200);
		expect(await empty.text()).toContain('name="pipeline"');
		expect(paths).toEqual([]);
		const result = await fetch(`${origin}/v1/cd/dashboard?pipeline=shop`);
		expect(result.status).toBe(200);
		expect(result.headers.get("cache-control")).toBe("no-store");
		expect(result.headers.get("content-security-policy")).toContain(
			"frame-ancestors 'none'",
		);
		const html = await result.text();
		for (const value of [
			"<h1>Deployment topology</h1>",
			"<h2>shop</h2>",
			"Source: checkout",
			'Stage: <a href="#stage-0">preview &lt;eu&gt;</a>',
			"shop/preview",
			"freight-19",
			"set-42",
			"No Camps assigned.",
		])
			expect(html).toContain(value);
		expect(html).not.toContain("<eu>");
		expect(paths).toEqual(["/v1/cd/pipelines/shop"]);
	});

	it("does not expose the dashboard through the default public mount", async () => {
		const host: CdHost = {
			handle: async () => {
				throw new Error("operator projection must not be read");
			},
		} as never;
		const origin = await serve(createCdHttpEntry(async () => host));
		const result = await fetch(`${origin}/v1/cd/dashboard?pipeline=shop`);
		expect(result.status).toBe(401);
		expect(await result.json()).toMatchObject({
			code: "cd-operator-read-denied",
		});
	});

	it("renders a safe retry state when the topology projection is unavailable", async () => {
		const host: CdHost = {
			handle: async () => ({
				status: 503,
				headers: {},
				body: new TextEncoder().encode("internal projection detail"),
			}),
		} as never;
		const origin = await serve(
			createCdHttpEntry(async () => host, { operatorReads: "allow" }),
		);
		const response = await fetch(`${origin}/v1/cd/dashboard?pipeline=shop`);
		expect(response.status).toBe(503);
		const html = await response.text();
		expect(html).toContain(
			"Pipeline data is unavailable. Try again in a moment.",
		);
		expect(html).not.toContain("internal projection detail");
	});

	it("reads scoped release pages, steps and measured exposure through the operator mount", async () => {
		const fixture = releaseFixture();
		const origin = await serve(
			createCdHttpEntry(async () => fixture, { operatorReads: "allow" }),
		);
		const open = (query: string) =>
			fetch(`${origin}/v1/cd/dashboard?${query}`, {
				headers: { cookie: "session=north" },
			});
		const first = await open("view=releases");
		expect(first.status).toBe(200);
		const list = await first.text();
		expect(list).toContain("checkout · 2.4.0");
		expect(fixture.paths).toEqual(["/v1/cd/releases?limit=20"]);
		const next = /cursor=([^"]+)">Older releases/u.exec(list)?.[1];
		expect(next).toBeTruthy();
		expect(await (await open(`view=releases&cursor=${next}`)).text()).toContain(
			"No releases in this view.",
		);
		const href = `release=${encodeURIComponent(releaseId)}`;
		expect(list).toContain(`href="/v1/cd/dashboard?${href}"`);
		const selected = await open(href);
		expect(selected.status).toBe(200);
		expect(selected.headers.get("content-security-policy")).toContain(
			"script-src 'sha256-",
		);
		expect(selected.headers.get("cache-control")).toBe("no-store");
		expect(selected.headers.get("referrer-policy")).toBe("no-referrer");
		const html = await selected.text();
		for (const value of [
			"Identical bytes",
			"2.3.0",
			"Unhealthy. Halt exposure",
			"Apple",
			"Android",
			"23 / 100 devices",
			"25% devices",
			"Eligible · restore",
			"Next actions",
			"recover",
			`sha256:${"2".padStart(64, "0")}`,
			`sha256:${"28".padStart(64, "0")}`,
			"release.OperationAccepted",
			"2026-10-07 17:29:00 UTC",
			'role="status"',
			'aria-live="polite"',
			"Loading live updates",
			"Stale · Refresh",
			'data-after="13"',
			"Migration history",
			"Go to source Set",
			'href="#trail-10"',
			"west/shop → east/shop",
			"Traffic shift confirmed",
			"Revision verified",
			"Data authority transferred",
			"Required services",
			"inventory",
			"/v1/cd/stream?scope=releases&after=",
		])
			expect(html).toContain(value);
		expect(
			[
				...html.matchAll(
					/<span class="release-state" data-state="([a-z]+)"/giu,
				),
			].map((match) => match[1]),
		).toEqual(["Failed", "Pending", "Partial", "Held", "Stale", "Recovered"]);
		expect(html).not.toMatch(/session=north|<script src|south tenant/u);
		expect(fixture.paths).toHaveLength(10);
	});
	it("denies direct release links outside the operator scope and never forwards a malformed selection", async () => {
		const fixture = releaseFixture();
		const denied = await serve(createCdHttpEntry(async () => fixture));
		const path = `/v1/cd/dashboard?release=${releaseId}`;
		expect((await fetch(denied + path)).status).toBe(401);
		expect(fixture.paths).toEqual([]);
		const origin = await serve(
			createCdHttpEntry(async () => fixture, { operatorReads: "allow" }),
		);
		const bad = await fetch(`${origin}${path}&release=%3Cscript%3E`);
		expect(bad.status).toBe(400);
		expect(fixture.paths).toEqual([]);
		const hidden = await fetch(origin + path, {
			headers: { cookie: "session=south" },
		});
		expect(hidden.status).toBe(401);
		expect(await hidden.text()).not.toMatch(
			/private session|checkout|2\.4\.0|session=south|sha256:/u,
		);
		expect(fixture.paths).toEqual([`/v1/cd/releases/${releaseId}`]);
	});
	it("renders untrusted package and provider labels as text and never reflects arbitrary response fields", async () => {
		const fixture = releaseFixture();
		const origin = await serve(
			createCdHttpEntry(
				async () => ({
					handle: async (request) => {
						const response = await fixture.handle(request);
						const page = JSON.parse(new TextDecoder().decode(response.body));
						page.value.app = '</h2><a href="javascript:bad()">package</a>';
						page.value.desired[0].provider = '<img src=x onerror="bad()">';
						page.value.desired[0].campId = "Bearer private-value";
						page.value.extra = "private details";
						return {
							...response,
							body: new TextEncoder().encode(JSON.stringify(page)),
						};
					},
				}),
				{ operatorReads: "allow" },
			),
		);
		const result = await fetch(
			`${origin}/v1/cd/dashboard?release=${releaseId}`,
			{ headers: { cookie: "session=north" } },
		);
		const html = await result.text();
		expect(result.status).toBe(200);
		expect(html).toContain("&lt;img src=x onerror=&quot;bad()&quot;&gt;");
		expect(html).toContain("&lt;a href=&quot;javascript:bad()&quot;&gt;");
		expect(html).not.toMatch(
			/<img|href="javascript:|private-value|private details/u,
		);
	});

	it("denies requests the read parser refuses", async () => {
		let handled = 0;
		const host: CdHost = {
			handle: async () => {
				handled += 1;
				return { status: 200, headers: {}, body: new Uint8Array() };
			},
		} as never;
		const origin = await serve(createCdHttpEntry(async () => host));
		const response = await fetch(`${origin}/v1/cd/pipelines/main`, {
			method: "POST",
		});
		expect(response.status).toBe(401);
		expect(await response.json()).toMatchObject({
			ok: false,
			code: "cd-operator-read-denied",
		});
		expect(handled).toBe(0);
	});

	it("composes once, and tries again after a failure", async () => {
		let calls = 0;
		const host = {} as CdHost;
		const load = memoizedCdHost(async () => {
			calls += 1;
			if (calls === 1) throw new Error("store briefly unreachable");
			return host;
		});
		await expect(load()).rejects.toThrow("briefly");
		expect(await load()).toBe(host);
		expect(await load()).toBe(host);
		expect(calls).toBe(2);
	});
});

describe("the owner's store, and the journal fleet in it", () => {
	const binding = {
		kind: "infisical-cloud-attach",
		endpoint: "https://app.infisical.com",
		projectId: "00000000-0000-4000-8000-000000000001",
		environment: "prod",
		secretPath: "/hobo-cd",
		relayIdentityId: "00000000-0000-4000-8000-000000000002",
	};

	it("reads the bundled coordinates, and refuses a malformed binding", () => {
		const parsed = parseCdStoreCoordinates(JSON.stringify(binding));
		expect(parsed.binding.siteUrl).toBe("https://app.infisical.com");
		expect(parsed.binding.projectId).toBe(binding.projectId);
		expect(parsed.binding.environment).toBe("prod");
		expect(parsed.binding.secretPath).toBe("/hobo-cd");
		expect(parsed.identityId).toBe(binding.relayIdentityId);
		expect(() => parseCdStoreCoordinates("{}")).toThrow(
			expect.objectContaining({ code: "cd-store-binding-invalid" }),
		);
	});

	it("treats a blank journal fleet env as not provisioned", () => {
		expect(journalFleetEnvProvisioned({ HOBO_CD_POSTGRES_FLEET: "  " })).toBe(
			false,
		);
		expect(journalFleetEnvProvisioned({ HOBO_CD_POSTGRES_FLEET: "f1" })).toBe(
			true,
		);
	});

	it("refuses a deployment that bundles no binding, naming the owner's store", () => {
		expect(() =>
			readCdStoreCoordinates(new URL("file:///nowhere/binding.json")),
		).toThrow(
			expect.objectContaining({
				code: "cd-store-binding-missing",
				message: expect.stringMatching(
					/owner's secret store.*none is committed/u,
				),
			}),
		);
	});

	it("names each composition by deployment and a fresh holder id", () => {
		const first = holderIdOf({ VERCEL_DEPLOYMENT_ID: "dpl_123" });
		const second = holderIdOf({ VERCEL_DEPLOYMENT_ID: "dpl_123" });
		expect(first).toMatch(/^hobo-cd-vercel:dpl_123:[0-9a-f-]{36}$/u);
		expect(second).toMatch(/^hobo-cd-vercel:dpl_123:[0-9a-f-]{36}$/u);
		expect(first).not.toBe(second);
		const unsetFirst = holderIdOf({});
		const unsetSecond = holderIdOf({});
		expect(unsetFirst).toMatch(/^hobo-cd-vercel:[^:]*:[0-9a-f-]{36}$/u);
		expect(unsetSecond).toMatch(/^hobo-cd-vercel:[^:]*:[0-9a-f-]{36}$/u);
		expect(unsetFirst).not.toBe(unsetSecond);
	});

	it("refuses a non-production deployment before opening the store", async () => {
		let opened = 0;
		await expect(
			composeVercelCdHost({
				env: { VERCEL_ENV: "preview" },
				cwd: "/tmp",
				open: () => {
					opened += 1;
					throw new Error("must not open");
				},
			}),
		).rejects.toMatchObject({ code: "cd-non-production-deployment" });
		expect(opened).toBe(0);
	});

	it("refuses an unset VERCEL_ENV before opening the store", async () => {
		let opened = 0;
		await expect(
			composeVercelCdHost({
				env: {},
				cwd: "/tmp",
				open: () => {
					opened += 1;
					throw new Error("must not open");
				},
			}),
		).rejects.toMatchObject({ code: "cd-non-production-deployment" });
		expect(opened).toBe(0);
	});

	it("refuses an unset VERCEL_ENV even with the allowance flag set", async () => {
		let opened = 0;
		await expect(
			composeVercelCdHost({
				env: { HOBO_CD_ALLOW_UNSET_VERCEL_ENV: "1" },
				cwd: "/tmp",
				open: () => {
					opened += 1;
					throw new Error("must not open");
				},
			}),
		).rejects.toMatchObject({ code: "cd-non-production-deployment" });
		expect(opened).toBe(0);
	});

	it("refuses a preview deployment even with the allowance flag set", async () => {
		let opened = 0;
		await expect(
			composeVercelCdHost({
				env: {
					VERCEL_ENV: "preview",
					HOBO_CD_ALLOW_UNSET_VERCEL_ENV: "1",
				},
				cwd: "/tmp",
				open: () => {
					opened += 1;
					throw new Error("must not open");
				},
			}),
		).rejects.toMatchObject({ code: "cd-non-production-deployment" });
		expect(opened).toBe(0);
	});

	it("refuses to start on a store with no journal fleet, never on SQLite", async () => {
		let opened = 0;
		await expect(
			composeVercelCdHost({
				env: { VERCEL_ENV: "production" },
				cwd: "/tmp",
				open: () => {
					opened += 1;
					return {
						id: "infisical",
						port: createMemorySecretsPort({ id: "memory" }),
						reference: (name) => `infisical://test/${name}`,
					};
				},
			}),
		).rejects.toMatchObject({ code: "cd-journal-not-provisioned" });
		expect(opened).toBe(1);
	});

	it("loadCdHost refuses a non-production deployment before reading the binding", async () => {
		await expect(loadCdHost()).rejects.toMatchObject({
			code: "cd-non-production-deployment",
		});
	});

	it("reads the topology files a deployment declares", () => {
		expect(topologyFilesOf({ HOBO_CD_TOPOLOGY: " a.ts, ,b.ts" })).toEqual([
			"a.ts",
			"b.ts",
		]);
		expect(topologyFilesOf({})).toEqual([]);
	});
});
