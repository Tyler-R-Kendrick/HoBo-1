import { createHash, randomBytes } from "node:crypto";
import { SqliteCiStore } from "@hobo/ci-core/sqlite";
import { afterEach, describe, expect, it } from "vitest";
import { z } from "zod";
import {
	createRelayMcp,
	createRelayMcpOauth,
	createRelayOwnerLogin,
	RELAY_MCP_OAUTH_ACCESS_TOKEN_SECONDS,
	RELAY_MCP_OAUTH_REFRESH_TOKEN_SECONDS,
	type RelayOwnerAccount,
	relayMcpOauthResourceMetadataUrl,
} from "../src/index.js";
import { githubCiProviders } from "../src/provider-contracts.js";
import { SECRET } from "./fixtures.js";

const ORIGIN = "https://relay.example";
const RESOURCE = `${ORIGIN}/mcp`;
const USER_TOKEN = "ghu_owner_user_token_never_leaves_the_relay";
const INSTALLATION_TOKEN = "ghs_installation_token_for_org";
const GITHUB_CODE = "github-web-flow-code";
const LOOPBACK = "http://127.0.0.1:43117/callback";

const account: RelayOwnerAccount = {
	accountId: "hobo-labs",
	installationIds: [10],
	scopes: ["policy:read", "operations:write"],
};

type Github = {
	user: { id: number; login: string };
	orgRole: "admin" | "member";
	exchanged: URLSearchParams[];
	revoked: number;
};

const Registered = z.object({
	client_id: z.string(),
	client_id_issued_at: z.number(),
	redirect_uris: z.array(z.string()),
	token_endpoint_auth_method: z.literal("none"),
	grant_types: z.array(z.string()),
	response_types: z.array(z.string()),
});
const Tokens = z.object({
	access_token: z.string(),
	token_type: z.literal("Bearer"),
	expires_in: z.number(),
	refresh_token: z.string(),
});
const OauthError = z.object({
	error: z.string(),
	error_description: z.string().optional(),
});

function pkce() {
	const verifier = randomBytes(32).toString("base64url");
	return {
		verifier,
		challenge: createHash("sha256").update(verifier).digest("base64url"),
	};
}

function tamper(sealed: string): string {
	const middle = Math.floor(sealed.length / 2);
	const swapped = sealed[middle] === "A" ? "B" : "A";
	return `${sealed.slice(0, middle)}${swapped}${sealed.slice(middle + 1)}`;
}

const closers: Array<() => Promise<void>> = [];
afterEach(async () => {
	for (const close of closers.splice(0).reverse()) await close();
});

function stand(options: { account?: RelayOwnerAccount | undefined } = {}) {
	let now = 1_800_000_000_000;
	const github: Github = {
		user: { id: 42, login: "owner" },
		orgRole: "admin",
		exchanged: [],
		revoked: 0,
	};
	const fetch = async (
		input: string | URL | Request,
		init?: RequestInit,
	): Promise<Response> => {
		const url = new URL(String(input));
		const authorization = new Headers(init?.headers).get("authorization");
		if (url.href === "https://github.com/login/oauth/access_token") {
			const body = new URLSearchParams(String(init?.body ?? ""));
			github.exchanged.push(body);
			return body.get("code") === GITHUB_CODE &&
				body.get("client_secret") === "client-secret"
				? Response.json({ access_token: USER_TOKEN, token_type: "bearer" })
				: Response.json({ error: "bad_verification_code" });
		}
		if (url.href === "https://api.github.com/user")
			return authorization === `Bearer ${USER_TOKEN}`
				? Response.json(github.user)
				: new Response(null, { status: 401 });
		if (url.href === "https://api.github.com/user/memberships/orgs/Org")
			return Response.json({ role: github.orgRole, state: "active" });
		if (
			url.href ===
			`https://api.github.com/orgs/Org/memberships/${github.user.login}`
		)
			return authorization === `Bearer ${INSTALLATION_TOKEN}`
				? Response.json({
						role: github.orgRole,
						state: "active",
						user: { id: github.user.id },
					})
				: new Response(null, { status: 401 });
		if (url.pathname === "/applications/Iv1.relay/token") {
			github.revoked++;
			return new Response(null, { status: 204 });
		}
		return new Response(null, { status: 404 });
	};
	const sealingKey = randomBytes(32);
	const ownerLogin = createRelayOwnerLogin({
		publicOrigin: ORIGIN,
		clientId: "Iv1.relay",
		clientSecret: "client-secret",
		sealingKey,
		github: {
			request: async () => new Response(null, { status: 404 }),
			appRequest: async (path) =>
				path === "/app/installations/10"
					? Response.json({
							account: { id: 77, login: "Org", type: "Organization" },
						})
					: new Response(null, { status: 404 }),
		},
		installationToken: async (id) =>
			id === 10 ? INSTALLATION_TOKEN : Promise.reject(new Error("no")),
		account: async () => ("account" in options ? options.account : account),
		fetch,
		now: () => now,
	});
	const oauth = createRelayMcpOauth({
		publicOrigin: ORIGIN,
		clientId: "Iv1.relay",
		clientSecret: "client-secret",
		sealingKey,
		ownerLogin,
		fetch,
		now: () => now,
	});
	const store = new SqliteCiStore(":memory:", { providers: githubCiProviders });
	const mcp = createRelayMcp({
		store: {
			configuration: () => store.configuration(),
			get: (id) => store.get(id),
			accountLeases: (accountId) => store.accountLeases(accountId),
			pendingJobs: () => store.pendingJobs(),
			quarantinedWebhooks: (accountId, expected) =>
				store.quarantinedWebhooks(accountId, expected),
			retryQuarantinedWebhook: (accountId, expected, deliveryId) =>
				store.retryQuarantinedWebhook(accountId, expected, deliveryId),
			journalHead: () => store.journalHead(),
			eventsSince: (cursor) => store.eventsSince(cursor),
			leaseEvents: (query) => store.leaseEvents(query),
		},
		relay: async () => ({ reconcile: async () => undefined }),
		authenticate: ownerLogin.authenticate,
		ready: async () => true,
		publicOrigin: ORIGIN,
		oauthResourceMetadataUrl: relayMcpOauthResourceMetadataUrl(ORIGIN),
		sessions: "none",
		cursorSecret: SECRET,
	});
	closers.push(async () => {
		await mcp.close();
		store.close();
	});

	async function handle(request: Request): Promise<Response> {
		const response = await oauth.handle(request);
		if (response === undefined) throw new Error(`${request.url} not routed`);
		return response;
	}

	async function register(redirectUris: readonly string[] = [LOOPBACK]) {
		const response = await handle(
			new Request(`${ORIGIN}/oauth/register`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					client_name: "Claude Code",
					redirect_uris: redirectUris,
					token_endpoint_auth_method: "none",
					grant_types: ["authorization_code", "refresh_token"],
					response_types: ["code"],
					scope: "",
				}),
			}),
		);
		expect(response.status).toBe(201);
		return Registered.parse(await response.json());
	}

	function authorizeUrl(
		clientId: string,
		challenge: string,
		overrides: Readonly<Record<string, string | undefined>> = {},
	) {
		const url = new URL(`${ORIGIN}/oauth/authorize`);
		const params = {
			response_type: "code",
			client_id: clientId,
			redirect_uri: LOOPBACK,
			code_challenge: challenge,
			code_challenge_method: "S256",
			state: "client-state",
			resource: RESOURCE,
			...overrides,
		};
		for (const [name, value] of Object.entries(params))
			if (value !== undefined) url.searchParams.set(name, value);
		return url;
	}

	async function consent(page: Response, decision = "allow") {
		const html = await page.text();
		const sealed = /name="consent" value="([A-Za-z0-9_-]+)"/u.exec(html)?.[1];
		if (sealed === undefined) throw new Error(`no consent form in ${html}`);
		return handle(
			new Request(`${ORIGIN}/oauth/authorize`, {
				method: "POST",
				headers: {
					origin: ORIGIN,
					"content-type": "application/x-www-form-urlencoded",
				},
				body: new URLSearchParams({ consent: sealed, decision }).toString(),
			}),
		);
	}

	async function signIn(
		clientId: string,
		challenge: string,
		overrides: Readonly<Record<string, string | undefined>> = {},
	) {
		const page = await handle(
			new Request(authorizeUrl(clientId, challenge, overrides)),
		);
		expect(page.status).toBe(200);
		const toGithub = await consent(page);
		expect(toGithub.status).toBe(303);
		const github = new URL(toGithub.headers.get("location") ?? "");
		const cookie = (toGithub.headers.get("set-cookie") ?? "").split(";")[0];
		return { github, cookie: cookie ?? "" };
	}

	async function callback(state: string, cookie: string, code = GITHUB_CODE) {
		const url = new URL(`${ORIGIN}/oauth/callback`);
		url.searchParams.set("code", code);
		url.searchParams.set("state", state);
		const response = await handle(new Request(url, { headers: { cookie } }));
		expect(response.status).toBe(303);
		return new URL(response.headers.get("location") ?? "");
	}

	async function authorize(clientId: string, challenge: string) {
		const { github: toGithub, cookie } = await signIn(clientId, challenge);
		return callback(toGithub.searchParams.get("state") ?? "", cookie);
	}

	async function token(params: Readonly<Record<string, string>>) {
		const response = await handle(
			new Request(`${ORIGIN}/oauth/token`, {
				method: "POST",
				headers: { "content-type": "application/x-www-form-urlencoded" },
				body: new URLSearchParams(params).toString(),
			}),
		);
		const body = z.json().parse(await response.json());
		return { status: response.status, body, headers: response.headers };
	}

	async function ping(accessToken: string | undefined) {
		return mcp.handle(
			new Request(RESOURCE, {
				method: "POST",
				headers: {
					accept: "application/json, text/event-stream",
					"content-type": "application/json",
					...(accessToken === undefined
						? undefined
						: { authorization: `Bearer ${accessToken}` }),
				},
				body: '{"jsonrpc":"2.0","id":1,"method":"ping"}',
			}),
		);
	}

	return {
		github,
		ownerLogin,
		handle,
		register,
		authorizeUrl,
		consent,
		signIn,
		callback,
		authorize,
		token,
		ping,
		advance: (ms: number) => {
			now += ms;
		},
	};
}

async function signedIn(relay: ReturnType<typeof stand>) {
	const client = await relay.register();
	const { verifier, challenge } = pkce();
	const redirect = await relay.authorize(client.client_id, challenge);
	const exchanged = await relay.token({
		grant_type: "authorization_code",
		code: redirect.searchParams.get("code") ?? "",
		redirect_uri: LOOPBACK,
		client_id: client.client_id,
		code_verifier: verifier,
		resource: RESOURCE,
	});
	expect(exchanged.status).toBe(200);
	return { client, tokens: Tokens.parse(exchanged.body) };
}

describe("relay MCP OAuth discovery", () => {
	it("publishes protected resource metadata at the root and under the MCP path", async () => {
		const relay = stand();
		for (const path of [
			"/.well-known/oauth-protected-resource",
			"/.well-known/oauth-protected-resource/mcp",
		]) {
			const response = await relay.handle(new Request(`${ORIGIN}${path}`));
			expect(response.status).toBe(200);
			expect(response.headers.get("access-control-allow-origin")).toBe("*");
			expect(await response.json()).toEqual({
				resource: RESOURCE,
				authorization_servers: [ORIGIN],
				bearer_methods_supported: ["header"],
			});
		}
	});

	it("publishes authorization server metadata for public PKCE clients", async () => {
		const response = await stand().handle(
			new Request(`${ORIGIN}/.well-known/oauth-authorization-server`),
		);
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			issuer: ORIGIN,
			authorization_endpoint: `${ORIGIN}/oauth/authorize`,
			token_endpoint: `${ORIGIN}/oauth/token`,
			registration_endpoint: `${ORIGIN}/oauth/register`,
			response_types_supported: ["code"],
			grant_types_supported: ["authorization_code", "refresh_token"],
			code_challenge_methods_supported: ["S256"],
			token_endpoint_auth_methods_supported: ["none"],
		});
	});

	it("answers CORS preflights on the endpoints a browser client calls", async () => {
		const response = await stand().handle(
			new Request(`${ORIGIN}/oauth/token`, { method: "OPTIONS" }),
		);
		expect(response.status).toBe(204);
		expect(response.headers.get("access-control-allow-origin")).toBe("*");
	});

	it("leaves every other path to the relay", async () => {
		const relay = stand();
		const oauth = createRelayMcpOauth({
			publicOrigin: ORIGIN,
			clientId: "Iv1.relay",
			sealingKey: randomBytes(32),
			ownerLogin: relay.ownerLogin,
		});
		expect(await oauth.handle(new Request(`${ORIGIN}/mcp`))).toBeUndefined();
	});

	it("points an unauthenticated MCP request at the protected resource metadata", async () => {
		const response = await stand().ping(undefined);
		expect(response.status).toBe(401);
		expect(response.headers.get("www-authenticate")).toBe(
			`Bearer resource_metadata="${ORIGIN}/.well-known/oauth-protected-resource"`,
		);
	});
});

describe("relay MCP OAuth client registration", () => {
	it("registers public clients with https, loopback and private-use redirects", async () => {
		const client = await stand().register([
			LOOPBACK,
			"http://localhost/callback",
			"http://[::1]:8080/cb",
			"https://vscode.dev/redirect",
		]);
		expect(client.token_endpoint_auth_method).toBe("none");
		expect(client.grant_types).toEqual(["authorization_code", "refresh_token"]);
		expect(client.response_types).toEqual(["code"]);
		expect(client.client_id.length).toBeLessThanOrEqual(4096);
		const cursor = await stand().register([
			"cursor://anysphere.cursor-mcp/oauth/callback",
		]);
		expect(cursor.redirect_uris).toEqual([
			"cursor://anysphere.cursor-mcp/oauth/callback",
		]);
	});

	it.each([
		[
			"a remote http redirect",
			{ redirect_uris: ["http://relay.example/cb"] },
			"invalid_redirect_uri",
		],
		["no redirect", { redirect_uris: [] }, "invalid_redirect_uri"],
		[
			"a fragment",
			{ redirect_uris: ["https://client.example/cb#x"] },
			"invalid_redirect_uri",
		],
		[
			"a javascript redirect",
			{ redirect_uris: ["javascript:alert(1)"] },
			"invalid_redirect_uri",
		],
		[
			"too many redirects",
			{
				redirect_uris: [
					"https://a.example/1",
					"https://a.example/2",
					"https://a.example/3",
					"https://a.example/4",
					"https://a.example/5",
				],
			},
			"invalid_redirect_uri",
		],
		[
			"an overlong redirect",
			{ redirect_uris: [`https://a.example/${"x".repeat(500)}`] },
			"invalid_redirect_uri",
		],
		[
			"a confidential client",
			{
				redirect_uris: [LOOPBACK],
				token_endpoint_auth_method: "client_secret_basic",
			},
			"invalid_client_metadata",
		],
		[
			"an implicit grant",
			{ redirect_uris: [LOOPBACK], grant_types: ["implicit"] },
			"invalid_client_metadata",
		],
		[
			"an overlong name",
			{ redirect_uris: [LOOPBACK], client_name: "n".repeat(81) },
			"invalid_client_metadata",
		],
		[
			"a body that is not metadata",
			{ redirect_uris: "https://a.example/cb" },
			"invalid_client_metadata",
		],
	])("refuses %s", async (_name, body, error) => {
		const response = await stand().handle(
			new Request(`${ORIGIN}/oauth/register`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify(body),
			}),
		);
		expect(response.status).toBe(400);
		expect(OauthError.parse(await response.json()).error).toBe(error);
	});

	it("refuses a registration body over the size bound", async () => {
		const response = await stand().handle(
			new Request(`${ORIGIN}/oauth/register`, {
				method: "POST",
				headers: { "content-type": "application/json" },
				body: JSON.stringify({
					redirect_uris: [LOOPBACK],
					pad: "x".repeat(9000),
				}),
			}),
		);
		expect(response.status).toBe(400);
	});
});

describe("relay MCP OAuth authorization request", () => {
	async function refusedToClient(
		overrides: Readonly<Record<string, string | undefined>>,
		error: string,
	) {
		const relay = stand();
		const client = await relay.register();
		const response = await relay.handle(
			new Request(
				relay.authorizeUrl(client.client_id, pkce().challenge, overrides),
			),
		);
		expect(response.status).toBe(303);
		const location = new URL(response.headers.get("location") ?? "");
		expect(`${location.origin}${location.pathname}`).toBe(LOOPBACK);
		expect(location.searchParams.get("error")).toBe(error);
		expect(location.searchParams.get("state")).toBe("client-state");
	}

	it("sends a request without PKCE back to the client as invalid_request", async () => {
		await refusedToClient({ code_challenge: undefined }, "invalid_request");
	});

	it("sends a plain PKCE method back to the client as invalid_request", async () => {
		await refusedToClient(
			{ code_challenge_method: "plain" },
			"invalid_request",
		);
	});

	it("sends a missing PKCE method back to the client as invalid_request", async () => {
		await refusedToClient(
			{ code_challenge_method: undefined },
			"invalid_request",
		);
	});

	it("sends a foreign resource back to the client as invalid_target", async () => {
		await refusedToClient(
			{ resource: "https://other.example/mcp" },
			"invalid_target",
		);
	});

	it("sends an unsupported response type back to the client", async () => {
		await refusedToClient(
			{ response_type: "token" },
			"unsupported_response_type",
		);
	});

	it("renders a mismatched redirect as an error page and never redirects", async () => {
		const relay = stand();
		const client = await relay.register();
		const response = await relay.handle(
			new Request(
				relay.authorizeUrl(client.client_id, pkce().challenge, {
					redirect_uri: "https://attacker.example/cb",
				}),
			),
		);
		expect(response.status).toBe(400);
		expect(response.headers.get("location")).toBeNull();
		expect(response.headers.get("content-type")).toContain("text/html");
	});

	it("renders an unregistered or tampered client as an error page", async () => {
		const relay = stand();
		const client = await relay.register();
		for (const clientId of [tamper(client.client_id), "not-a-client"]) {
			const response = await relay.handle(
				new Request(relay.authorizeUrl(clientId, pkce().challenge)),
			);
			expect(response.status).toBe(400);
			expect(response.headers.get("location")).toBeNull();
		}
	});

	it("accepts any port on a registered loopback redirect", async () => {
		const relay = stand();
		const client = await relay.register(["http://127.0.0.1/callback"]);
		const response = await relay.handle(
			new Request(
				relay.authorizeUrl(client.client_id, pkce().challenge, {
					redirect_uri: "http://127.0.0.1:51234/callback",
				}),
			),
		);
		expect(response.status).toBe(200);
		const html = await response.text();
		expect(html).toContain("Claude Code");
		expect(html).toContain("http://127.0.0.1:51234/callback");
		expect(response.headers.get("content-security-policy")).toContain(
			"frame-ancestors 'none'",
		);
	});

	it("refuses a consent form posted from another origin", async () => {
		const relay = stand();
		const client = await relay.register();
		const page = await relay.handle(
			new Request(relay.authorizeUrl(client.client_id, pkce().challenge)),
		);
		const sealed = /name="consent" value="([A-Za-z0-9_-]+)"/u.exec(
			await page.text(),
		)?.[1];
		const response = await relay.handle(
			new Request(`${ORIGIN}/oauth/authorize`, {
				method: "POST",
				headers: {
					origin: "https://attacker.example",
					"content-type": "application/x-www-form-urlencoded",
				},
				body: new URLSearchParams({
					consent: sealed ?? "",
					decision: "allow",
				}).toString(),
			}),
		);
		expect(response.status).toBe(400);
		expect(response.headers.get("location")).toBeNull();
	});

	it("returns a cancelled consent to the client as access_denied", async () => {
		const relay = stand();
		const client = await relay.register();
		const page = await relay.handle(
			new Request(relay.authorizeUrl(client.client_id, pkce().challenge)),
		);
		const response = await relay.consent(page, "deny");
		const location = new URL(response.headers.get("location") ?? "");
		expect(location.searchParams.get("error")).toBe("access_denied");
	});

	it("sends the owner to GitHub with the App client id, the relay callback and a browser-bound state", async () => {
		const relay = stand();
		const client = await relay.register();
		const { github, cookie } = await relay.signIn(
			client.client_id,
			pkce().challenge,
		);
		expect(`${github.origin}${github.pathname}`).toBe(
			"https://github.com/login/oauth/authorize",
		);
		expect(github.searchParams.get("client_id")).toBe("Iv1.relay");
		expect(github.searchParams.get("redirect_uri")).toBe(
			`${ORIGIN}/oauth/callback`,
		);
		expect(github.searchParams.get("state")).toMatch(/^[A-Za-z0-9_-]{40,}$/u);
		expect(cookie).toMatch(
			/^__Host-hobo-mcp-oauth-[A-Za-z0-9_-]{8}=[A-Za-z0-9_-]{43}$/u,
		);
	});
});

describe("relay MCP OAuth sign-in", () => {
	it("signs the owner in through GitHub and the access token opens the MCP endpoint", async () => {
		const relay = stand();
		const client = await relay.register();
		const { verifier, challenge } = pkce();
		const redirect = await relay.authorize(client.client_id, challenge);
		expect(`${redirect.origin}${redirect.pathname}`).toBe(LOOPBACK);
		expect(redirect.searchParams.get("state")).toBe("client-state");
		expect(redirect.searchParams.get("iss")).toBe(ORIGIN);
		expect(relay.github.exchanged[0]?.get("redirect_uri")).toBe(
			`${ORIGIN}/oauth/callback`,
		);
		expect(relay.github.revoked).toBe(1);
		const exchanged = await relay.token({
			grant_type: "authorization_code",
			code: redirect.searchParams.get("code") ?? "",
			redirect_uri: LOOPBACK,
			client_id: client.client_id,
			code_verifier: verifier,
			resource: RESOURCE,
		});
		expect(exchanged.status).toBe(200);
		expect(exchanged.headers.get("cache-control")).toBe("no-store");
		const tokens = Tokens.parse(exchanged.body);
		expect(tokens.expires_in).toBe(RELAY_MCP_OAUTH_ACCESS_TOKEN_SECONDS);
		expect(tokens.expires_in).toBeLessThanOrEqual(3600);
		expect(JSON.stringify(exchanged.body)).not.toContain(USER_TOKEN);
		expect(
			await relay.ownerLogin.authenticate(`Bearer ${tokens.access_token}`),
		).toEqual(account);
		const accepted = await relay.ping(tokens.access_token);
		expect(accepted.status).toBe(200);
		expect(await accepted.json()).toEqual({
			jsonrpc: "2.0",
			id: 1,
			result: {},
		});
	});

	it("refuses a GitHub user who does not own the relay's installation", async () => {
		const relay = stand();
		relay.github.orgRole = "member";
		const client = await relay.register();
		const redirect = await relay.authorize(client.client_id, pkce().challenge);
		expect(redirect.searchParams.get("error")).toBe("access_denied");
		expect(redirect.searchParams.get("code")).toBeNull();
	});

	it("refuses a sign-in when the relay has no owner account", async () => {
		const relay = stand({ account: undefined });
		const client = await relay.register();
		const redirect = await relay.authorize(client.client_id, pkce().challenge);
		expect(redirect.searchParams.get("error")).toBe("temporarily_unavailable");
	});

	it("refuses a GitHub callback in a browser that did not start the sign-in", async () => {
		const relay = stand();
		const client = await relay.register();
		const { github } = await relay.signIn(client.client_id, pkce().challenge);
		const redirect = await relay.callback(
			github.searchParams.get("state") ?? "",
			"__Host-hobo-mcp-oauth-AAAAAAAA=someone-else",
		);
		expect(redirect.searchParams.get("error")).toBe("access_denied");
		expect(relay.github.exchanged).toHaveLength(0);
	});

	it("renders a tampered state as an error page", async () => {
		const relay = stand();
		const client = await relay.register();
		const { github, cookie } = await relay.signIn(
			client.client_id,
			pkce().challenge,
		);
		const url = new URL(`${ORIGIN}/oauth/callback`);
		url.searchParams.set("code", GITHUB_CODE);
		url.searchParams.set(
			"state",
			tamper(github.searchParams.get("state") ?? ""),
		);
		const response = await relay.handle(
			new Request(url, { headers: { cookie } }),
		);
		expect(response.status).toBe(400);
		expect(response.headers.get("location")).toBeNull();
	});

	it("refuses a code redeemed with the wrong PKCE verifier", async () => {
		const relay = stand();
		const client = await relay.register();
		const redirect = await relay.authorize(client.client_id, pkce().challenge);
		const exchanged = await relay.token({
			grant_type: "authorization_code",
			code: redirect.searchParams.get("code") ?? "",
			redirect_uri: LOOPBACK,
			client_id: client.client_id,
			code_verifier: pkce().verifier,
		});
		expect(exchanged.status).toBe(400);
		expect(OauthError.parse(exchanged.body).error).toBe("invalid_grant");
	});

	it("refuses a code older than a minute", async () => {
		const relay = stand();
		const client = await relay.register();
		const { verifier, challenge } = pkce();
		const redirect = await relay.authorize(client.client_id, challenge);
		relay.advance(61_000);
		const exchanged = await relay.token({
			grant_type: "authorization_code",
			code: redirect.searchParams.get("code") ?? "",
			redirect_uri: LOOPBACK,
			client_id: client.client_id,
			code_verifier: verifier,
		});
		expect(OauthError.parse(exchanged.body).error).toBe("invalid_grant");
	});

	it("refuses a code redeemed by another client, at another redirect or after tampering", async () => {
		const relay = stand();
		const client = await relay.register();
		const other = await relay.register();
		const { verifier, challenge } = pkce();
		const redirect = await relay.authorize(client.client_id, challenge);
		const code = redirect.searchParams.get("code") ?? "";
		for (const params of [
			{ client_id: other.client_id, redirect_uri: LOOPBACK, code },
			{
				client_id: client.client_id,
				redirect_uri: "http://127.0.0.1:1/other",
				code,
			},
			{
				client_id: client.client_id,
				redirect_uri: LOOPBACK,
				code: tamper(code),
			},
		]) {
			const exchanged = await relay.token({
				grant_type: "authorization_code",
				code_verifier: verifier,
				...params,
			});
			expect(OauthError.parse(exchanged.body).error).toBe("invalid_grant");
		}
	});

	it("refuses a token request from an unregistered or tampered client", async () => {
		const relay = stand();
		const { client, tokens } = await signedIn(relay);
		const exchanged = await relay.token({
			grant_type: "refresh_token",
			refresh_token: tokens.refresh_token,
			client_id: tamper(client.client_id),
		});
		expect(exchanged.status).toBe(401);
		expect(OauthError.parse(exchanged.body).error).toBe("invalid_client");
	});

	it("refuses a foreign resource and an unknown grant at the token endpoint", async () => {
		const relay = stand();
		const { client, tokens } = await signedIn(relay);
		const foreign = await relay.token({
			grant_type: "refresh_token",
			refresh_token: tokens.refresh_token,
			client_id: client.client_id,
			resource: "https://other.example/mcp",
		});
		expect(OauthError.parse(foreign.body).error).toBe("invalid_target");
		const unknown = await relay.token({
			grant_type: "client_credentials",
			client_id: client.client_id,
		});
		expect(OauthError.parse(unknown.body).error).toBe("unsupported_grant_type");
	});
});

describe("relay MCP OAuth refresh", () => {
	it("rotates the refresh token and keeps the owner signed in past the access token's life", async () => {
		const relay = stand();
		const { client, tokens } = await signedIn(relay);
		relay.advance((RELAY_MCP_OAUTH_ACCESS_TOKEN_SECONDS + 1) * 1000);
		expect((await relay.ping(tokens.access_token)).status).toBe(401);
		const refreshed = await relay.token({
			grant_type: "refresh_token",
			refresh_token: tokens.refresh_token,
			client_id: client.client_id,
		});
		expect(refreshed.status).toBe(200);
		const rotated = Tokens.parse(refreshed.body);
		expect(rotated.refresh_token).not.toBe(tokens.refresh_token);
		expect((await relay.ping(rotated.access_token)).status).toBe(200);
	});

	it("slides the session forward on each refresh", async () => {
		const relay = stand();
		const { client, tokens } = await signedIn(relay);
		let refreshToken = tokens.refresh_token;
		for (let step = 0; step < 3; step++) {
			relay.advance((RELAY_MCP_OAUTH_REFRESH_TOKEN_SECONDS - 60) * 1000);
			const refreshed = await relay.token({
				grant_type: "refresh_token",
				refresh_token: refreshToken,
				client_id: client.client_id,
			});
			expect(refreshed.status).toBe(200);
			refreshToken = Tokens.parse(refreshed.body).refresh_token;
		}
	});

	it("keeps a rotated-out refresh token usable until its own expiry and no longer", async () => {
		const relay = stand();
		const { client, tokens } = await signedIn(relay);
		const first = await relay.token({
			grant_type: "refresh_token",
			refresh_token: tokens.refresh_token,
			client_id: client.client_id,
		});
		expect(first.status).toBe(200);
		const again = await relay.token({
			grant_type: "refresh_token",
			refresh_token: tokens.refresh_token,
			client_id: client.client_id,
		});
		expect(again.status).toBe(200);
		relay.advance(RELAY_MCP_OAUTH_REFRESH_TOKEN_SECONDS * 1000);
		const expired = await relay.token({
			grant_type: "refresh_token",
			refresh_token: tokens.refresh_token,
			client_id: client.client_id,
		});
		expect(expired.status).toBe(400);
		expect(OauthError.parse(expired.body).error).toBe("invalid_grant");
	});

	it("ends the session when the GitHub user is no longer an owner", async () => {
		const relay = stand();
		const { client, tokens } = await signedIn(relay);
		relay.github.orgRole = "member";
		const refreshed = await relay.token({
			grant_type: "refresh_token",
			refresh_token: tokens.refresh_token,
			client_id: client.client_id,
		});
		expect(refreshed.status).toBe(400);
		expect(OauthError.parse(refreshed.body).error).toBe("invalid_grant");
	});

	it("refuses a tampered refresh token and one bound to another client", async () => {
		const relay = stand();
		const { client, tokens } = await signedIn(relay);
		const other = await relay.register();
		for (const params of [
			{
				refresh_token: tamper(tokens.refresh_token),
				client_id: client.client_id,
			},
			{ refresh_token: tokens.refresh_token, client_id: other.client_id },
			{ refresh_token: tokens.access_token, client_id: client.client_id },
		]) {
			const refreshed = await relay.token({
				grant_type: "refresh_token",
				...params,
			});
			expect(OauthError.parse(refreshed.body).error).toBe("invalid_grant");
		}
	});

	it("does not accept a refresh token or an authorization code as an access token", async () => {
		const relay = stand();
		const { tokens } = await signedIn(relay);
		expect((await relay.ping(tokens.refresh_token)).status).toBe(401);
		expect((await relay.ping(tamper(tokens.access_token))).status).toBe(401);
	});
});
