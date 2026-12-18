import { generateKeyPairSync } from "node:crypto";
import { describe, expect, it } from "vitest";
import type { JsonObject } from "../../../json-inspect.js";
import { liveSession } from "../session.js";
import { runProtectedJob } from "./job.js";
import { appEntry, entry } from "./store.js";

const origin = "http://127.0.0.1:4321";
const scope = { appId: 31, installationId: 46, ownerId: 12, repositoryId: 92 };
const owner = { id: scope.ownerId, login: "sample", type: "User" };
const repo = "sample/cart";
const store = {
	region: "us",
	project: "example",
	environment: "dev",
	folder: "/demo",
};
const binding = { ...store, accessToken: "local-session" };
const request = {
	repo,
	kind: "gateway",
	saved: ["anthropic"],
	input: { prompt: "Name a fruit.", preference: "quality", cents: 0.2 },
};
const { privateKey } = generateKeyPairSync("rsa", { modulusLength: 2048 });
const pem = privateKey.export({ format: "pem", type: "pkcs1" }).toString();
const value = crypto.randomUUID();

function fixture() {
	const records = new Map<string, string>();
	const events: string[] = [];
	let suspended = false;
	const send: typeof fetch = async (url, init) => {
		const req = new Request(url, init);
		const { origin: host, pathname: path, searchParams } = new URL(req.url);
		events.push(req.method + " " + path);
		if (host === "https://api.github.com") {
			if (path.endsWith("/conversions"))
				return Response.json({ id: 31, slug: "example", owner, pem });
			if (path === "/app/installations/46")
				return Response.json({
					id: 46,
					app_id: 31,
					account: owner,
					suspended_at: suspended ? "now" : null,
				});
			if (path.endsWith("/access_tokens"))
				return Response.json({
					token: "temporary",
					expires_at: new Date(Date.now() + 600000).toISOString(),
				});
			if (path === "/installation/repositories")
				return Response.json({
					repositories: [
						{ full_name: repo, id: 92, owner },
						{ full_name: "sample/other", id: 93, owner },
					],
				});
		}
		if (host === "https://app.infisical.com") {
			if (path.endsWith("/oidc-auth/login")) {
				expect(await req.json()).toMatchObject({
					identityId: "example-job",
					jwt: expect.stringMatching(/^test\./u),
				});
				return Response.json({
					accessToken: "for-this-job",
					expiresIn: 60,
					tokenType: "Bearer",
				});
			}
			expect(req.headers.get("authorization")).toMatch(
				/^Bearer (local-session|for-this-job)$/u,
			);
			if (path === "/api/v4/secrets") {
				expect(searchParams.get("viewSecretValue")).toBe("false");
				return Response.json({
					secrets: Array.from(records.keys(), (secretKey) => ({
						secretKey,
						version: 1,
					})),
				});
			}
			const name = path.slice("/api/v4/secrets/".length);
			if (req.method === "POST" || req.method === "PATCH")
				records.set(name, (await req.json()).secretValue);
			return records.has(name)
				? Response.json({
						secret: {
							secretKey: name,
							version: 1,
							secretValue: records.get(name),
						},
					})
				: new Response(null, { status: 404 });
		}
		if (host === "https://api.anthropic.com") {
			expect(req.headers.get("x-api-key")).toBe(value);
			return Response.json({
				model: "claude-haiku-5-5",
				content: [{ type: "text", text: "Pear" }],
				usage: { input_tokens: 5, output_tokens: 2 },
			});
		}
		throw Error("Unexpected request");
	};
	function start(site = origin) {
		const session = liveSession(site, undefined, send);
		const call = (path: string, body?: JsonObject) =>
			session(
				new Request(
					site + "/api/live/" + path,
					body ? { method: "POST", body: JSON.stringify(body) } : {},
				),
			);
		return async (path: string, body: JsonObject = {}) => {
			const response = await call(path, body);
			const text = await response.text();
			expect(text).not.toContain(value);
			expect(text).not.toMatch(
				/PRIVATE KEY|local-session|temporary|for-this-job/u,
			);
			return { status: response.status, data: JSON.parse(text) };
		};
	}
	async function register() {
		const session = liveSession(origin, undefined, send);
		const call = (path: string, body?: JsonObject) =>
			session(
				new Request(
					origin + "/api/live/" + path,
					body ? { method: "POST", body: JSON.stringify(body) } : {},
				),
			);
		expect((await call("connection/unlock", binding)).ok).toBe(true);
		const { url } = await (
			await call("github/register", { example: "sandbox" })
		).json();
		const result = await call(
			"github/callback?code=test&state=" +
				new URL(url).searchParams.get("state"),
		);
		const install = new URL(String(result.headers.get("Location")));
		const completed = await call(
			"github/installed?installation_id=46&state=" +
				install.searchParams.get("state"),
		);
		expect(completed.headers.get("Location")).toBe(
			origin + "/HoBo/examples/?github=connected#sandbox",
		);
		expect(records.has(appEntry)).toBe(true);
	}
	return {
		register,
		events,
		records,
		send,
		start,
		suspend: () => {
			suspended = true;
		},
	};
}

describe("repository connections", () => {
	it("restores an installed App across restarts, scopes access and keeps keys out of responses", async () => {
		const { start, register, suspend, events } = fixture();
		await register();
		const first = start();
		expect(await first("connection/unlock", binding)).toMatchObject({
			data: { restored: true },
		});
		expect(await first("connection/select", { repo })).toMatchObject({
			data: { enabled: [], targets: [] },
		});
		expect(
			await first("connection/save", { provider: "anthropic", value }),
		).toMatchObject({ data: { enabled: ["anthropic"] } });
		await first("connection/targets", { targets: ["cloudflare", "arbitrary"] });
		const second = start();
		await second("connection/unlock", binding);
		expect(await second("connection/select", { repo })).toMatchObject({
			data: { enabled: ["anthropic"], targets: ["cloudflare"] },
		});
		expect(await second("run", request)).toMatchObject({
			data: { answer: "Pear" },
		});
		expect((await second("run", { ...request, id: "relay" })).status).toBe(403);
		expect(
			(
				await second("run", {
					...request,
					input: { ...request.input, endpoints: {} },
				})
			).status,
		).toBe(403);
		expect((await second("run", { ...request, kind: "sandbox" })).status).toBe(
			403,
		);
		expect(
			(await second("run", { ...request, repo: "sample/other" })).status,
		).toBe(403);
		expect(
			(await first("connection/select", { repo: "sample/other" })).data.enabled,
		).toEqual([]);
		expect((await first("run", request)).status).toBe(403);
		await first("connection/select", { repo });
		expect(
			(await first("connection/disable", { provider: "anthropic" })).data
				.enabled,
		).toEqual([]);
		expect((await second("run", request)).status).toBe(403);
		await first("connection/save", { provider: "anthropic", value });
		suspend();
		expect((await second("run", request)).status).toBe(403);
		expect(
			(await first("connection/save", { provider: "boat", value })).status,
		).toBe(400);
		await first("github/disconnect");
		expect((await first("connection/status")).data).toEqual({
			unlocked: false,
			repo: "",
		});
		expect(events.filter((x) => x.endsWith("/conversions"))).toHaveLength(1);
	});
	it("never unlocks a folder from a hosted site", async () => {
		const { start, events } = fixture();
		expect(
			(await start("https://example.com")("connection/unlock", binding)).status,
		).toBe(400);
		expect(events).toEqual([]);
	});
	it("exchanges a job assertion and reads only the approved route", async () => {
		const { send, records, events } = fixture();
		const claims = {
			iss: "https://token.actions.githubusercontent.com",
			aud: "https://app.infisical.com",
			repository_id: "92",
			repository_owner_id: "12",
			environment: "hobo-examples",
			event_name: "workflow_dispatch",
			ref: "refs/heads/main",
			exp: Date.now() / 1000 + 240,
		};
		const job = {
			...request,
			scope,
			store: { ...store, identity: "example-job" },
		};
		const source = (override: Partial<typeof claims>) => () => async () =>
			"test." +
			Buffer.from(JSON.stringify({ ...claims, ...override })).toString(
				"base64url",
			) +
			".signature";
		for (const override of [
			{ exp: 1 },
			{ iss: "other" },
			{ repository_id: "93" },
			{ repository_owner_id: "13" },
			{ environment: "dev" },
			{ event_name: "pull_request" },
			{ ref: "refs/heads/other" },
			{ aud: "another" },
		])
			await expect(
				runProtectedJob(job, send, source(override)),
			).rejects.toThrow();
		expect(events).toEqual([]);
		records.set(entry(scope, "enabled"), JSON.stringify(request.saved));
		records.set(entry(scope, "anthropic"), value);
		expect(await runProtectedJob(job, send, source({}))).toMatchObject({
			answer: "Pear",
		});
		expect(events).toEqual([
			"POST /api/v1/auth/oidc-auth/login",
			"GET /api/v4/secrets/" + entry(scope, "enabled"),
			"GET /api/v4/secrets/" + entry(scope, "anthropic"),
			"POST /v1/messages",
		]);
	});
});

it.each(["openai", "anthropic"])(
	"exchanges a job identity only for the selected %s model",
	async (provider) => {
		const open = provider === "openai";
		const audience = open
			? "https://api.openai.com/v1"
			: "https://api.anthropic.com";
		const claims = {
			iss: "https://token.actions.githubusercontent.com",
			aud: audience,
			repository_id: "92",
			repository_owner_id: "12",
			environment: "hobo-examples",
			event_name: "workflow_dispatch",
			ref: "refs/heads/main",
			exp: Date.now() / 1000 + 240,
		};
		const assertion =
			"test." +
			Buffer.from(JSON.stringify(claims)).toString("base64url") +
			".signature";
		const model = open ? "gpt-4.1-mini" : "claude-haiku-5-5";
		const job = {
			scope,
			kind: "gateway",
			input: {
				...request.input,
				policy: { routes: [{ tag: provider, id: model }] },
			},
			oidc: {
				openai: {
					identity_provider_id: "example",
					service_account_id: "sample",
				},
				anthropic: {
					federation_rule_id: "sample",
					organization_id: "org",
					workspace_id: "workspace",
				},
			},
		};
		const urls: string[] = [];
		const send: typeof fetch = async (url, init) => {
			const req = new Request(url, init);
			urls.push(req.url);
			expect(req.redirect).toBe("error");
			if (req.url.endsWith("/oauth/token")) {
				const body = await req.json();
				expect(open ? body.subject_token : body.assertion).toBe(assertion);
				expect(body).toMatchObject(open ? job.oidc.openai : job.oidc.anthropic);
				return Response.json({
					token_type: "Bearer",
					expires_in: 600,
					access_token: value,
				});
			}
			expect(req.headers.get("authorization")).toBe("Bearer " + value);
			expect(req.headers.has("x-api-key")).toBe(false);
			return Response.json({
				model,
				choices: [{ message: { content: "Pear" } }],
				content: [{ type: "text", text: "Pear" }],
				usage: { input_tokens: 12, output_tokens: 2 },
			});
		};
		const source = () => async () => assertion;
		await expect(
			runProtectedJob(
				{ ...job, input: { ...job.input, cents: 0 } },
				send,
				source,
			),
		).rejects.toThrow();
		expect(urls).toEqual([]);
		const result = await runProtectedJob(job, send, source);
		expect(result).toMatchObject({ answer: "Pear" });
		expect(urls).toEqual(
			open
				? [
						"https://auth.openai.com/oauth/token",
						"https://api.openai.com/v1/chat/completions",
					]
				: [
						"https://api.anthropic.com/v1/oauth/token",
						"https://api.anthropic.com/v1/messages",
					],
		);
	},
);
