import type { JsonValue } from "@bufbuild/protobuf";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import {
	createInfisicalClient,
	type InfisicalAuth,
	InfisicalError,
	type InfisicalErrorCode,
	oidcAuth,
	parseInfisicalBinding,
} from "../src/index.js";
import {
	createFakeInfisical,
	type FakeInfisical,
	fakeJwt,
} from "./support/fake-infisical.js";

const IDENTITY = "11111111-2222-4333-8444-555555555555";
const scope = {
	projectId: "proj-1",
	environment: "prod",
	secretPath: "/hobo-ci-relay",
};

let fake: FakeInfisical;
let server: { url: string; close: () => Promise<void> };
let clock: number;
let sleeps: number[];
let jwtCalls: number;
const JWT = fakeJwt("owner:acme:project:hobo-ci:environment:production");

beforeEach(async () => {
	fake = createFakeInfisical();
	fake.identities.push({
		kind: "oidc",
		identityId: IDENTITY,
		jwt: JWT,
		access: "read",
	});
	server = await fake.listen();
	clock = 1_000_000;
	sleeps = [];
	jwtCalls = 0;
});

afterEach(async () => {
	await server.close();
});

function client(
	auth: InfisicalAuth = oidcAuth({
		identityId: IDENTITY,
		jwt: async () => {
			jwtCalls++;
			return JWT;
		},
	}),
	retry = {},
) {
	return createInfisicalClient({
		binding: parseInfisicalBinding({ siteUrl: server.url, ...scope }),
		auth,
		now: () => clock,
		sleep: async (ms) => {
			sleeps.push(ms);
		},
		retry,
	});
}

function logins() {
	return fake.requests.filter((request) => request.path.includes("/auth/"))
		.length;
}

async function caught(promise: Promise<unknown>): Promise<InfisicalError> {
	try {
		await promise;
	} catch (error) {
		if (error instanceof InfisicalError) return error;
		throw error;
	}
	throw new Error("expected an InfisicalError");
}

describe("OIDC login and reads", () => {
	it("logs in with the workload JWT and lists the folder in one request", async () => {
		fake.seed(scope, "HOBO_CI_PUBLIC_URL", "https://ci.example.com");
		fake.seed(scope, "CRON_SECRET", "c".repeat(40));
		const secrets = await client().listSecrets();
		expect(
			Object.fromEntries(secrets.map((s) => [s.secretKey, s.value])),
		).toEqual({
			HOBO_CI_PUBLIC_URL: "https://ci.example.com",
			CRON_SECRET: "c".repeat(40),
		});
		const list = fake.requests.find((r) =>
			r.path.startsWith("/api/v4/secrets"),
		);
		expect(list?.path).toBe(
			"/api/v4/secrets?projectId=proj-1&environment=prod&secretPath=%2Fhobo-ci-relay&viewSecretValue=true&recursive=false&expandSecretReferences=false&includeImports=false",
		);
		expect(list?.authorized).toBe(true);
		const login = fake.requests[0];
		expect(login?.path).toBe("/api/v1/auth/oidc-auth/login");
		expect(login?.body).toEqual({ identityId: IDENTITY, jwt: JWT });
	});

	it("caches the access token until shortly before it expires", async () => {
		fake.expiresIn = 120;
		const c = client();
		await c.listSecrets();
		clock += 100_000;
		await c.listSecrets();
		expect(logins()).toBe(1);
		// A tenth of the lifetime (12 s) before expiry it signs in again.
		clock += 9_000;
		await c.listSecrets();
		expect(logins()).toBe(2);
		expect(jwtCalls).toBe(2);
	});

	it("shares one login between concurrent requests", async () => {
		const c = client();
		await Promise.all([c.listSecrets(), c.listSecrets(), c.listSecrets()]);
		expect(logins()).toBe(1);
	});

	it("signs in again once when the server has expired the token", async () => {
		const c = client();
		await c.listSecrets();
		fake.revokeTokens();
		await c.listSecrets();
		expect(logins()).toBe(2);
	});

	it("gives up as unauthorized when a fresh token is refused too", async () => {
		const c = client();
		fake.fail(
			(r) => r.path.startsWith("/api/v4/secrets"),
			{ status: 401, body: { reqId: "r1", message: "nope" } },
			2,
		);
		const error = await caught(c.listSecrets());
		expect(error.code).toBe("unauthorized");
		expect(logins()).toBe(2);
	});

	it("does not retry 403 and names it forbidden", async () => {
		fake.fail((r) => r.path.startsWith("/api/v4/secrets"), {
			status: 403,
			body: { reqId: "req-403", message: "Permission denied" },
		});
		const error = await caught(client().listSecrets());
		expect(error.code).toBe("forbidden");
		expect(error.reqId).toBeUndefined();
		expect(sleeps).toEqual([]);
	});

	it("retries 429 honouring Retry-After, capped", async () => {
		fake.fail(
			(r) => r.path.startsWith("/api/v4/secrets"),
			{ status: 429, headers: { "retry-after": "2" }, body: {} },
			2,
		);
		await client(undefined, { maxDelayMs: 1500 }).listSecrets();
		expect(sleeps).toEqual([1500, 1500]);
	});

	it("stops after the retry budget and reports rate-limited", async () => {
		fake.fail(
			(r) => r.path.startsWith("/api/v4/secrets"),
			{ status: 429, body: {} },
			10,
		);
		const error = await caught(
			client(undefined, { attempts: 3 }).listSecrets(),
		);
		expect(error.code).toBe("rate-limited");
		expect(sleeps).toEqual([250, 500]);
	});

	it("retries 5xx with exponential backoff and reports unavailable", async () => {
		fake.fail(
			(r) => r.path.startsWith("/api/v4/secrets"),
			{ status: 503, body: {} },
			10,
		);
		const error = await caught(
			client(undefined, { attempts: 4 }).listSecrets(),
		);
		expect(error.code).toBe("unavailable");
		expect(sleeps).toEqual([250, 500, 1000]);
	});

	it("recovers when a 5xx clears within the budget", async () => {
		fake.seed(scope, "A", "1");
		fake.fail((r) => r.path.startsWith("/api/v4/secrets"), {
			status: 502,
			body: {},
		});
		expect((await client().listSecrets()).length).toBe(1);
	});

	it("treats an unreachable server as unavailable", async () => {
		const c = client(undefined, { attempts: 2 });
		await server.close();
		const error = await caught(c.listSecrets());
		expect(error.code).toBe("unavailable");
		server = await fake.listen();
	});

	it("refuses a login without retrying it", async () => {
		const error = await caught(
			client(
				oidcAuth({
					identityId: IDENTITY,
					jwt: async () => fakeJwt("someone-else"),
				}),
			).listSecrets(),
		);
		expect(error.code).toBe("login-denied");
		expect(logins()).toBe(1);
	});

	it("reports a missing workload token as jwt-unavailable", async () => {
		const error = await caught(
			client(
				oidcAuth({
					identityId: IDENTITY,
					jwt: async () => {
						throw new Error("no x-vercel-oidc-token header");
					},
				}),
			).listSecrets(),
		);
		expect(error.code).toBe("jwt-unavailable");
		expect(logins()).toBe(0);
	});

	it("refuses a secret whose value the identity may not view", async () => {
		fake.seed(scope, "HIDDEN", "x", { hidden: true });
		expect((await caught(client().getSecret("HIDDEN"))).code).toBe(
			"value-hidden",
		);
	});

	it("reads a named secret and an older version", async () => {
		fake.seed(scope, "KEY", "one");
		fake.seed(scope, "KEY", "two");
		const c = client();
		expect(await c.getSecret("KEY")).toMatchObject({
			value: "two",
			version: 2,
		});
		expect(await c.getSecret("KEY", 1)).toMatchObject({
			value: "one",
			version: 1,
		});
		expect((await caught(c.getSecret("MISSING"))).code).toBe("not-found");
		expect((await caught(c.getSecret("../x"))).code).toBe("invalid-input");
	});

	it("rejects a 2xx answer that is not the documented shape", async () => {
		fake.fail((r) => r.path.startsWith("/api/v4/secrets"), {
			status: 200,
			body: { secrets: [{ secretKey: 7 }] },
		});
		expect((await caught(client().listSecrets())).code).toBe(
			"invalid-response",
		);
	});

	it("reports the identity's recorded role for a project it is a member of", async () => {
		fake.identities.push({
			kind: "oidc",
			identityId: "member-identity",
			jwt: JWT,
			access: "read",
			projects: { "proj-1": "viewer" },
		});
		const c = client(
			oidcAuth({ identityId: "member-identity", jwt: async () => JWT }),
		);
		expect(await c.readProjectIdentity("member-identity")).toEqual({
			identityId: "member-identity",
			projectId: "proj-1",
			roles: ["viewer"],
		});
	});

	it("finds the identity's membership past the first page of project identities", async () => {
		const others = Array.from({ length: 100 }, (_, index) => ({
			identityId: `other-${index}`,
			roles: [{ role: "viewer" }],
			identity: { id: `other-${index}`, projectId: "proj-1" },
		}));
		fake.fail(
			(request) =>
				request.path.startsWith("/api/v1/projects/proj-1/identities") &&
				!request.path.includes("offset=100"),
			{ status: 200, body: { identityMemberships: others } },
		);
		fake.fail(
			(request) =>
				request.path.startsWith("/api/v1/projects/proj-1/identities") &&
				request.path.includes("offset=100"),
			{
				status: 200,
				body: {
					identityMemberships: [
						{
							identityId: IDENTITY,
							roles: [{ role: "viewer" }],
							identity: { id: IDENTITY, projectId: "proj-1" },
						},
					],
				},
			},
		);
		expect(await client().readProjectIdentity(IDENTITY)).toEqual({
			identityId: IDENTITY,
			projectId: "proj-1",
			roles: ["viewer"],
		});
	});

	it("refuses to answer when the project identity list never ends", async () => {
		const full = Array.from({ length: 100 }, (_, index) => ({
			identityId: `other-${index}`,
			roles: [{ role: "viewer" }],
			identity: { id: `other-${index}`, projectId: "proj-1" },
		}));
		fake.fail(
			(request) =>
				request.path.startsWith("/api/v1/projects/proj-1/identities"),
			{ status: 200, body: { identityMemberships: full } },
			1000,
		);
		expect((await caught(client().readProjectIdentity(IDENTITY))).code).toBe(
			"invalid-response",
		);
	});

	it("refuses to expose another identity's membership to a valid caller", async () => {
		fake.identities.push({
			kind: "oidc",
			identityId: "member-identity",
			jwt: JWT,
			access: "read",
			projects: { "proj-1": "viewer" },
		});
		expect(
			(await caught(client().readProjectIdentity("member-identity"))).code,
		).toBe("not-found");
	});

	it("rejects mismatched, duplicate, missing, and empty membership records", async () => {
		const membershipPath =
			"/api/v1/projects/proj-1/identities?limit=100&offset=0";
		for (const [body, code] of [
			[{}, "invalid-response"],
			[
				{
					identityMemberships: [
						{
							identityId: "other-identity",
							roles: [{ role: "viewer" }],
							identity: { id: "other-identity", projectId: "proj-1" },
						},
					],
				},
				"not-found",
			],
			[
				{
					identityMemberships: [
						{
							identityId: IDENTITY,
							roles: [{ role: "viewer" }],
							identity: { id: IDENTITY, projectId: "proj-other" },
						},
					],
				},
				"invalid-response",
			],
			[
				{
					identityMemberships: [
						{
							identityId: IDENTITY,
							roles: [{ role: "viewer" }],
							identity: { id: "other-identity", projectId: "proj-1" },
						},
					],
				},
				"invalid-response",
			],
			[
				{
					identityMemberships: [
						{
							identityId: IDENTITY,
							roles: [],
							identity: { id: IDENTITY, projectId: "proj-1" },
						},
					],
				},
				"invalid-response",
			],
			[
				{
					identityMemberships: [
						{
							identityId: IDENTITY,
							roles: [{ role: "" }],
							identity: { id: IDENTITY, projectId: "proj-1" },
						},
					],
				},
				"invalid-response",
			],
			[
				{
					identityMemberships: [
						{
							identityId: IDENTITY,
							roles: [{ role: "viewer" }],
							identity: { id: IDENTITY, projectId: "proj-1" },
						},
						{
							identityId: IDENTITY,
							roles: [{ role: "viewer" }],
							identity: { id: IDENTITY, projectId: "proj-1" },
						},
					],
				},
				"invalid-response",
			],
		] satisfies [JsonValue, InfisicalErrorCode][]) {
			fake.fail((request) => request.path === membershipPath, {
				status: 200,
				body,
			});
			expect((await caught(client().readProjectIdentity(IDENTITY))).code).toBe(
				code,
			);
		}
	});

	it("fails closed for a project the identity is not a member of, whatever the calling token's reach", async () => {
		fake.identities.push({
			kind: "oidc",
			identityId: "deploy-project-identity",
			jwt: JWT,
			access: "write",
			projects: { "proj-deploy": "viewer" },
		});
		const deployScope = parseInfisicalBinding({
			siteUrl: server.url,
			projectId: "proj-deploy",
			environment: "prod",
			secretPath: "/",
		});
		const writer = client(
			oidcAuth({ identityId: "deploy-project-identity", jwt: async () => JWT }),
		);
		expect(
			await writer
				.forBinding(deployScope)
				.readProjectIdentity("deploy-project-identity"),
		).toEqual({
			identityId: "deploy-project-identity",
			projectId: "proj-deploy",
			roles: ["viewer"],
		});
		expect(
			(await caught(writer.readProjectIdentity("deploy-project-identity")))
				.code,
		).toBe("not-found");
		expect((await caught(client().readProjectIdentity(IDENTITY))).code).toBe(
			"not-found",
		);
	});
});

describe("writes", () => {
	beforeEach(() => {
		fake.identities.push({
			kind: "universal-auth",
			clientId: "owner-client",
			clientSecret: "owner-client-secret-value",
			access: "write",
		});
	});

	const writer: InfisicalAuth = {
		method: "universal-auth",
		clientId: "owner-client",
		clientSecret: "owner-client-secret-value",
	};

	it("creates a missing secret and updates an existing one", async () => {
		const c = client(writer);
		expect(await c.putSecret("HOBO_CI_GITHUB_APP_ID", "123")).toEqual({
			version: 1,
		});
		expect(await c.putSecret("HOBO_CI_GITHUB_APP_ID", "456")).toEqual({
			version: 2,
		});
		expect(fake.value(scope, "HOBO_CI_GITHUB_APP_ID")).toBe("456");
		expect(
			fake.requests
				.filter((r) => r.path.startsWith("/api/v4/"))
				.map((r) => r.method),
		).toEqual(["PATCH", "POST", "PATCH"]);
		expect(
			fake.requests.find((r) => r.method === "POST" && r.path.includes("/v4/"))
				?.body,
		).toEqual({
			projectId: "proj-1",
			environment: "prod",
			secretPath: "/hobo-ci-relay",
			secretValue: "123",
			type: "shared",
		});
	});

	it("is refused for a read-only identity", async () => {
		expect((await caught(client().putSecret("X", "y"))).code).toBe("forbidden");
	});

	it("reports a secret-protection approval instead of claiming success", async () => {
		fake.fail((r) => r.method === "PATCH", {
			status: 200,
			body: { approval: { id: "a1", policyId: "p", slug: "s" } },
		});
		expect((await caught(client(writer).putSecret("X", "y"))).code).toBe(
			"approval-required",
		);
	});

	it("accepts an access token the Infisical CLI already issued", async () => {
		const token = fake.tokenFor("write");
		await client({ method: "access-token", accessToken: token }).putSecret(
			"K",
			"v",
		);
		expect(logins()).toBe(0);
	});
});

describe("a one-use writer session", () => {
	const deployScope = {
		projectId: "proj-deploy",
		environment: "prod",
		secretPath: "/",
	};

	beforeEach(() => {
		// The capture writer: Universal Auth with a client secret Infisical
		// lets log in once (`numUsesLimit: 1`), and a role that writes but
		// cannot read back.
		fake.identities.push({
			kind: "universal-auth",
			clientId: "writer-client",
			clientSecret: "writer-one-use-secret",
			access: "write-only",
			usesLeft: 1,
		});
	});

	const writer: InfisicalAuth = {
		method: "universal-auth",
		clientId: "writer-client",
		clientSecret: "writer-one-use-secret",
	};

	it("signs in once, writes to two projects on that login, and cannot read back", async () => {
		const runtime = client(writer);
		const { expiresAtMs } = await runtime.signIn();
		expect(expiresAtMs).toBe(clock + fake.expiresIn * 1000);
		const deploy = runtime.forBinding(
			parseInfisicalBinding({ siteUrl: server.url, ...deployScope }),
		);
		await runtime.putSecret("HOBO_CI_WEBHOOK_SECRET", "w".repeat(40));
		await deploy.putSecret("VERCEL_TOKEN", "vercel-token-fixture");
		expect(fake.value(scope, "HOBO_CI_WEBHOOK_SECRET")).toBe("w".repeat(40));
		expect(fake.value(deployScope, "VERCEL_TOKEN")).toBe(
			"vercel-token-fixture",
		);
		expect(logins()).toBe(1);
		expect((await caught(runtime.listSecretNames())).code).toBe("forbidden");
	});

	it("revokes the token for every bound client, and the spent secret cannot sign in again", async () => {
		const runtime = client(writer);
		const deploy = runtime.forBinding(
			parseInfisicalBinding({ siteUrl: server.url, ...deployScope }),
		);
		await runtime.signIn();
		const [token] = fake.issuedTokens;
		await deploy.revoke();
		expect(fake.revokedTokens).toEqual([token]);
		// The next write needs a login, and the one-use secret is spent.
		expect((await caught(runtime.putSecret("X", "y"))).code).toBe(
			"login-denied",
		);
	});

	it("refuses to bind a client to another Infisical origin", () => {
		expect(() =>
			client(writer).forBinding(
				parseInfisicalBinding({
					siteUrl: "https://elsewhere.example.com",
					...deployScope,
				}),
			),
		).toThrow(InfisicalError);
	});

	it("never revokes an access token its owner supplied", async () => {
		const token = fake.tokenFor("write");
		await client({ method: "access-token", accessToken: token }).revoke();
		expect(fake.revokedTokens).toEqual([]);
	});
});

describe("redaction", () => {
	it("never puts the JWT, the access token or a value in an error", async () => {
		fake.seed(scope, "SECRET", "value-that-must-not-leak");
		const c = client();
		await c.listSecrets();
		const token = fake.issuedTokens[0] ?? "";
		fake.fail(
			(r) => r.path.startsWith("/api/v4/secrets"),
			{
				status: 400,
				body: {
					reqId: "req-1",
					message: `echo ${token} ${JWT} value-that-must-not-leak`,
				},
			},
			5,
		);
		const errors = [
			await caught(c.listSecrets()),
			await caught(c.getSecret("SECRET")),
		];
		for (const error of errors) {
			const rendered = `${error.message} ${String(error)} ${JSON.stringify(error)} ${error.stack}`;
			expect(rendered).not.toContain(token);
			expect(rendered).not.toContain(JWT);
			expect(rendered).not.toContain("value-that-must-not-leak");
		}
		expect(token).not.toBe("");
	});
});

describe("secret write uncertainty", () => {
	it.each([400, 401, 403])(
		"does not expose a provider field echoing the written value on HTTP %i",
		async (status) => {
			const secret = "privateownervalue";
			const send = vi.fn<typeof fetch>(async () =>
				Response.json({ reqId: secret }, { status }),
			);
			const c = createInfisicalClient({
				binding: parseInfisicalBinding({ siteUrl: server.url, ...scope }),
				auth: { method: "access-token", accessToken: "fixture-token" },
				fetch: send,
			});
			const error = await caught(c.putSecret("KEY", secret));
			expect(
				`${error.message} ${error.stack} ${JSON.stringify(error)}`,
			).not.toContain(secret);
			expect(error.reqId).toBeUndefined();
			expect(send).toHaveBeenCalledTimes(1);
		},
	);

	it.each([
		{ method: "PATCH", failure: "response" },
		{ method: "PATCH", failure: "transport" },
		{ method: "POST", failure: "response" },
		{ method: "POST", failure: "transport" },
	] as const)(
		"does not replay an applied $method after a $failure failure",
		async ({ method, failure }) => {
			const secret = "fixture-private-value";
			let stored = "initial";
			const send = vi.fn<typeof fetch>(async (_url, init) => {
				expect(init?.method).toBe(method);
				stored = secret;
				if (send.mock.calls.length === 1) {
					stored = "newer-independent-value";
					if (failure === "transport") throw new Error(secret);
					return new Response("{}", { status: 503 });
				}
				return Response.json({ secret: { version: 1 } });
			});
			const c = createInfisicalClient({
				binding: parseInfisicalBinding({ siteUrl: server.url, ...scope }),
				auth: { method: "access-token", accessToken: "fixture-token" },
				fetch: send,
				sleep: async () => {},
			});
			const error = await caught(
				method === "PATCH"
					? c.putSecret("KEY", secret)
					: c.createSecret("KEY", secret),
			);
			expect(error).toMatchObject({
				code: "write-uncertain",
				retryable: false,
			});
			expect(send).toHaveBeenCalledTimes(1);
			expect(stored).toBe("newer-independent-value");
			expect(
				`${error.message} ${error.stack} ${JSON.stringify(error)}`,
			).not.toContain(secret);
		},
	);

	it("does not reauthenticate and replay a write after a 401", async () => {
		fake.fail(
			(request) =>
				request.method === "PATCH" &&
				request.path.startsWith("/api/v4/secrets"),
			{ status: 401, body: {} },
		);
		const error = await caught(client().putSecret("KEY", "fixture"));
		expect(error.code).toBe("unauthorized");
		expect(
			fake.requests.filter((request) => request.method === "PATCH"),
		).toHaveLength(1);
		expect(logins()).toBe(1);
	});

	it("does not replay the create fallback after an uncertain POST", async () => {
		const send = vi.fn<typeof fetch>(async (_url, init) =>
			init?.method === "PATCH"
				? new Response("{}", { status: 404 })
				: new Response("{}", { status: 503 }),
		);
		const c = createInfisicalClient({
			binding: parseInfisicalBinding({ siteUrl: server.url, ...scope }),
			auth: { method: "access-token", accessToken: "fixture-token" },
			fetch: send,
		});
		expect((await caught(c.putSecret("KEY", "fixture"))).code).toBe(
			"write-uncertain",
		);
		expect(send.mock.calls.map(([, init]) => init?.method)).toEqual([
			"PATCH",
			"POST",
		]);
	});

	it.each([408, 429])(
		"does not replay a write after HTTP %i",
		async (status) => {
			const send = vi.fn<typeof fetch>(
				async () => new Response("{}", { status }),
			);
			const c = createInfisicalClient({
				binding: parseInfisicalBinding({ siteUrl: server.url, ...scope }),
				auth: { method: "access-token", accessToken: "fixture-token" },
				fetch: send,
			});
			expect((await caught(c.putSecret("KEY", "fixture"))).code).toBe(
				"write-uncertain",
			);
			expect(send).toHaveBeenCalledTimes(1);
		},
	);

	it("reports an invalid successful write receipt as uncertain", async () => {
		const send = vi.fn<typeof fetch>(async () => Response.json({}));
		const c = createInfisicalClient({
			binding: parseInfisicalBinding({ siteUrl: server.url, ...scope }),
			auth: { method: "access-token", accessToken: "fixture-token" },
			fetch: send,
		});
		expect((await caught(c.putSecret("KEY", "fixture"))).code).toBe(
			"write-uncertain",
		);
		expect(send).toHaveBeenCalledTimes(1);
	});
});
