import assert from "node:assert/strict";
import { createHash, randomBytes } from "node:crypto";
import { type TestContext, test } from "node:test";
import { createEmulator } from "emulate";
import fc from "fast-check";
import {
	createManualClock,
	createMemoryEphemeralState,
} from "../../../../packages/internal/data/kv/dist/index.js";
import { createControlAuthenticator } from "../../../../packages/internal/providers/ci/gh-actions/dist/control-auth.js";
import { createGithubAppTransport } from "../../../../packages/internal/providers/ci/gh-actions/dist/github.js";
import { parseRelaySessionKey } from "../../../../packages/internal/providers/ci/gh-actions/dist/relay-cache/index.js";
import { createStatelessAppOnboarding } from "../../../../packages/internal/providers/ci/gh-actions/dist/stateless-app-onboarding.js";
import { discoverGithub } from "../scripts/github-discovery.mts";

const origin = "https://relay.example.test";
const login = "custom-maintainer";
const repository = login + "/project.private";
const excluded = login + "/different";
const appId = 8527,
	installation = 6195,
	clientId = "Iv1.local";
const existing = "/ci/app-registration/existing?repository=";
const secret = () => randomBytes(32).toString("base64url");
const digest = (value: string) =>
	createHash("sha256").update(value).digest("hex");

async function github(t: TestContext) {
	const clientSecret = secret();
	const service = await createEmulator({
		service: "github",
		port: 0,
		hostname: "127.0.0.1",
		seed: {
			github: {
				users: [{ login }, { login: "visitor" }],
				repos: [repository, excluded].map((full) => ({
					owner: login,
					name: full.split("/")[1],
					private: true,
				})),
				oauth_apps: [
					{
						client_id: clientId,
						client_secret: clientSecret,
						name: "Relay",
						redirect_uris: [origin + "/ci/app-registration/oauth/callback"],
					},
				],
				apps: [
					{
						app_id: appId,
						slug: "custom-relay",
						name: "Relay",
						permissions: {
							metadata: "read",
							contents: "read",
							actions: "read",
						},
						installations: [
							{
								installation_id: installation,
								account: login,
								repository_selection: "selected",
								repositories: [repository],
							},
						],
					},
				],
			},
		},
	});
	t.after(() => service.close());
	const privateKey = service.generatedSecrets.find(
		(item) =>
			item.kind === "github.app_private_key" && item.id === String(appId),
	)?.value;
	assert(privateKey);
	const calls: string[] = [];
	const send: typeof fetch = async (input, init) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		assert(
			["https://api.github.com", "https://github.com"].includes(url.origin),
		);
		assert(["127.0.0.1", "localhost"].includes(new URL(service.url).hostname));
		calls.push(request.method + " " + url.pathname);
		return fetch(
			new Request(service.url + url.pathname + url.search, request),
			{ redirect: "manual" },
		);
	};
	const app = { appId: String(appId), privateKey, fetch: send };
	return {
		transport: createGithubAppTransport(app),
		app,
		clientSecret,
		send,
		calls,
	};
}

async function session(t: TestContext, installationIds: number[]) {
	const env = await github(t);
	const controlToken = secret(),
		invite = secret(),
		accountId = "sample";
	const verified: number[] = [];
	const clock = createManualClock(Date.now());
	const options = {
		now: clock.now,
		state: createMemoryEphemeralState({ now: clock.now }),
		environment: "test",
		sessionKey: parseRelaySessionKey(randomBytes(32)),
		publicOrigin: origin,
		appId,
		clientId,
		clientSecret: env.clientSecret,
		github: env.transport,
		fetch: env.send,
		authenticate: createControlAuthenticator(
			JSON.stringify({
				tokens: [
					{
						accountId,
						installationIds,
						tokenSha256: digest(controlToken),
						scopes: ["repositories:write", "policy:read"],
					},
				],
			}),
		),
		owner: {
			accountId,
			tokenSha256: digest(invite),
			controlToken,
			expiresAt: clock.now() + 600000,
		},
		onVerified: (_: string, id: number) => verified.push(id),
	};
	const route = async (path: string, init?: RequestInit) => {
		const request = new Request(new URL(path, origin), init);
		assert.equal(new URL(request.url).origin, origin);
		const response =
			await createStatelessAppOnboarding(options).handle(request);
		assert(response);
		return response;
	};
	const boot = await route("/ci/app-bootstrap/start", {
		method: "POST",
		headers: { origin, authorization: "Bearer " + invite },
	});
	assert.equal(boot.status, 200);
	const cookie = cookies(boot);
	const path = existing + encodeURIComponent(repository);
	const open = (browser = cookie, target = path) =>
		route(target, { headers: { cookie: browser } });
	const submit = async (browser: string, label: string) => {
		const html = await (await open(browser)).text();
		assert(html.includes(label));
		const review = /data-review="([\w.-]+)"/.exec(html)?.[1];
		assert(review);
		return route(path, {
			method: "POST",
			headers: { cookie: browser, origin, "x-github-review": review },
		});
	};
	const principal = () =>
		createStatelessAppOnboarding(options).authenticate(
			"Bearer " + controlToken,
		);
	return {
		...env,
		verified,
		route,
		open,
		submit,
		path,
		cookie,
		principal,
		clock,
	};
}

function cookies(response: Response) {
	return response.headers
		.getSetCookie()
		.map((value) => value.split(";")[0])
		.join("; ");
}

test("emulated GitHub preserves an existing private repository grant through relay restart and limits the App token to selected repositories", async (t) => {
	const { transport, calls, verified, open, clock } = await session(t, [
		installation,
	]);
	for (let reload = 0; reload < 3; reload++) {
		const response = await open();
		assert.equal(response.status, 200);
		assert.deepEqual(response.headers.getSetCookie(), []);
		assert.match(await response.text(), /GitHub is connected/);
	}
	assert.deepEqual(
		calls,
		Array(3).fill("GET /repos/" + repository + "/installation"),
	);
	clock.advance(599999);
	const denied = await open(undefined, existing + encodeURIComponent(excluded));
	assert.equal(denied.status, 503);
	assert.doesNotMatch(
		await denied.text(),
		/Authorize with GitHub|installations\/new|data-review="[^"]/,
	);
	assert.deepEqual(verified, []);
	const beforeExpiry = calls.length;
	clock.advance(1);
	assert.equal((await open()).status, 403);
	assert.equal(calls.length, beforeExpiry);
	const read = (name: string) =>
		transport.request(installation, "/repos/" + name);
	const [allowed, forbidden] = await Promise.all([
		read(repository),
		read(excluded),
	]);
	assert.equal(allowed.status, 200);
	assert.equal((await allowed.json()).full_name, repository);
	assert.equal(forbidden.status, 403);
	assert.deepEqual(
		calls.filter((path) => path.startsWith("POST")),
		["POST /app/installations/" + installation + "/access_tokens"],
	);
});

async function approve(t: TestContext, actor: string) {
	const relay = await session(t, []);
	const { cookie, submit, send, route, path, principal } = relay;
	const start = await submit(cookie, "Authorize with GitHub");
	const target = new URL((await start.json()).authorizeUrl);
	assert.equal(target.pathname, "/login/oauth/authorize");
	assert.equal(target.searchParams.get("code_challenge_method"), "S256");
	assert.equal((await send(target)).status, 200);
	const form = target.searchParams;
	form.set("login", actor);
	const approved = await send("https://github.com/login/oauth/callback", {
		method: "POST",
		body: form,
	});
	assert.equal(approved.status, 302);
	const location = approved.headers.get("location");
	assert(location);
	const callback = () =>
		route(location, {
			headers: { cookie: cookies(start), accept: "text/html" },
		});
	const complete = await callback();
	assert.equal(complete.status, 303);
	assert.equal(complete.headers.get("location"), path);
	assert.equal((await callback()).status, 403);
	assert.deepEqual((await principal())?.installationIds, []);
	const consent = await submit(cookies(complete), "Use existing installation");
	return { ...relay, consent };
}

test("only an installation administrator can complete the link", async (t) => {
	const { verified, consent, principal } = await approve(t, "visitor");
	assert.equal(consent.status, 403);
	assert.deepEqual(verified, []);
	assert.deepEqual((await principal())?.installationIds, []);
});

test("emulated GitHub one-use authorization returns to the selected installation, confirms once and survives reconstruction", async (t) => {
	const { verified, consent, principal, calls, open } = await approve(t, login);
	assert.equal(consent.status, 200);
	assert.deepEqual(verified, [installation]);
	assert.deepEqual((await principal())?.installationIds, [installation]);
	assert.match(await (await open()).text(), /GitHub is connected/);
	assert.deepEqual(
		calls.filter((path) => path.startsWith("POST")),
		["POST /login/oauth/callback", "POST /login/oauth/access_token"],
	);
});

test("App discovery rejects incomplete emulator metadata and tenant, grant and suspension mutations", async (t) => {
	const { app, send, calls, transport } = await github(t);
	const account = await (await transport.appRequest("/users/" + login)).json();
	assert.equal(account.login, login);
	assert(Number.isSafeInteger(account.id) && account.id > 0);
	const probe = (repo: string, request = send) =>
		discoverGithub({
			repo,
			ownerType: "User",
			ownerId: account.id,
			app: { id: app.appId, privateKey: app.privateKey },
			send: request,
			signal: new AbortController().signal,
		});
	assert.equal((await probe(repository)).code, "GITHUB_INVALID_RESPONSE");
	const supplyEmulatorTargetId =
		(mutation: Record<string, unknown> = {}): typeof fetch =>
		async (input, init) => {
			const request = new Request(input, init);
			const response = await send(request);
			if (!response.ok) return response;
			const path = new URL(request.url).pathname;
			const extend = (entry: object) => ({
				target_id: account.id,
				...entry,
				...mutation,
			});
			if (path.endsWith("/installation"))
				return Response.json(extend(await response.json()));
			if (path === "/app/installations")
				return Response.json((await response.json()).map(extend));
			return response;
		};
	const installed = await probe(repository, supplyEmulatorTargetId());
	assert.equal(installed.state, "installed");
	assert.equal(installed.installationId, String(installation));
	assert.equal(
		(await probe(excluded, supplyEmulatorTargetId())).state,
		"needs-access",
	);
	for (const mutation of [
		{ app_id: appId + 1 },
		{ app_slug: "some-other-app" },
		{ target_type: "Organization" },
		{ id: 0 },
		{ account: { ...account, login: "visitor" } },
	]) {
		assert.equal(
			(await probe(repository, supplyEmulatorTargetId(mutation))).state,
			"unknown",
		);
	}
	assert.equal(
		(
			await probe(
				repository,
				supplyEmulatorTargetId({ suspended_at: "2025-01-01T12:00:00Z" }),
			)
		).state,
		"suspended",
	);
	await fc.assert(
		fc.asyncProperty(
			fc.integer({ min: 1, max: 100000 }),
			fc.boolean(),
			async (offset, both) => {
				const id = account.id + offset;
				const mutation = {
					target_id: id,
					...(both ? { account: { ...account, id } } : {}),
				};
				assert.equal(
					(await probe(repository, supplyEmulatorTargetId(mutation))).code,
					"GITHUB_IDENTITY_MISMATCH",
				);
			},
		),
		{ numRuns: 64, seed: 214731 },
	);
	assert(calls.every((path) => path.startsWith("GET ")));
});

test("only the installed repository's App token can resolve the external writer and reader trust", async (t) => {
	const { transport, send, calls } = await github(t);
	const { resolveDeploySubject } = await import(
		"../../../../apps/cli/dist/ci-secret-store-github.js"
	);
	const { githubDeployTrust, githubDeployReaderTrust } = await import(
		"../../../../packages/internal/providers/secrets/claim-adapters/dist/index.js"
	);
	const token = await transport.installationToken(installation);
	const credentials = {
		async resolve(ref: string, purpose: string) {
			assert.equal(purpose, "ci-secret-store");
			assert.equal(ref, "github-app://" + repository);
			return { token };
		},
	};
	const template = "/repos/" + repository + "/actions/oidc/customization/sub";
	let subjectChecks = 0;
	const resolveWithTemplate = (subject: unknown) =>
		resolveDeploySubject({
			repository,
			credentials,
			fetch: async (input, init) => {
				const request = new Request(input, init);
				assert.equal(request.method, "GET");
				assert.equal(new URL(request.url).origin, "https://api.github.com");
				assert(request.headers.get("authorization") === "Bearer " + token);
				if (new URL(request.url).pathname !== template) return send(request);
				subjectChecks++;
				return Response.json(subject);
			},
		});
	const selected = await resolveWithTemplate({
		use_default: true,
		use_immutable_subject: true,
	});
	assert.equal(selected.repository, repository);
	assert.equal(selected.format, "immutable");
	const writer = githubDeployTrust(selected);
	const reader = githubDeployReaderTrust(selected);
	for (const trust of [writer, reader]) {
		assert.equal(trust.issuer, "https://token.actions.githubusercontent.com");
		assert.equal(trust.claims?.repository_id, selected.repositoryId);
		assert.equal(trust.claims?.repository_owner_id, selected.repositoryOwnerId);
		assert.equal(trust.claims?.ref, "refs/heads/main");
		assert.equal(
			trust.claims?.job_workflow_ref,
			repository + "/.github/workflows/relay-deploy.yml@refs/heads/main",
		);
		assert(!JSON.stringify(trust).includes(token));
	}
	assert.equal(
		writer.subject,
		selected.subjectPrefix + ":environment:hobo-ci-app-credentials",
	);
	assert.equal(
		reader.subject,
		selected.subjectPrefix + ":environment:hobo-ci-deploy",
	);
	assert.notDeepEqual(writer.audiences, reader.audiences);
	for (const invalid of [
		{},
		{ use_default: true, sub_claim_prefix: "repo:" + excluded },
		{
			use_default: false,
			include_claim_keys: ["actor"],
			use_immutable_subject: true,
		},
	]) {
		await assert.rejects(resolveWithTemplate(invalid), {
			code: "SECRET_STORE_OIDC_SUBJECT_UNRESOLVED",
		});
	}
	assert.equal(subjectChecks, 4);
	const before = calls.length;
	await assert.rejects(
		resolveDeploySubject({ repository: excluded, credentials, fetch: send }),
		{ code: "HOBO_CI_SECRET_STORE_GITHUB_APP_REQUIRED" },
	);
	assert.equal(calls.length, before);
	assert.deepEqual(
		calls.filter((x) => x.startsWith("POST")),
		["POST /app/installations/" + installation + "/access_tokens"],
	);
});
