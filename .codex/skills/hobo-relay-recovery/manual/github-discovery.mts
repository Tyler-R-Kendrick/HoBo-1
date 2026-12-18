import assert from "node:assert/strict";
import { generateKeyPairSync, verify } from "node:crypto";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import fc from "fast-check";
import {
	discoverGithub,
	type GithubDiscoveryOptions,
} from "../scripts/github-discovery.mts";

const pact = JSON.parse(
	readFileSync(
		new URL(
			"../../../../packages/internal/providers/ci/gh-actions/contracts/onboarding-boundary.pact.json",
			import.meta.url,
		),
		"utf8",
	),
);
function fixture(path: string) {
	const value = pact.interactions.find(
		(row: { request: { path: string } }) => row.request.path === path,
	);
	assert(value);
	return value.response.body;
}
const application = { ...fixture("/app"), client_id: "fixture-client" };
const repo = "widget/repo";
const owner = { login: "Widget", id: 16, type: "Organization" };
const target = { ...fixture(`/repos/${repo}`), owner };
const installation = {
	...fixture("/app/installations/5"),
	...fixture(`/repos/${repo}/installation`),
	app_slug: application.slug,
	account: owner,
	target_type: owner.type,
	target_id: owner.id,
	repository_selection: "all",
};
const outsider = {
	...installation,
	id: 6,
	account: { ...owner, id: 9, login: "Other" },
	target_id: 9,
};
const trusted = {
	id: String(application.id),
	slug: application.slug,
	clientId: application.client_id,
};
const pair = generateKeyPairSync("rsa", { modulusLength: 2048 });
const key = pair.privateKey.export({ type: "pkcs8", format: "pem" }).toString();
const base = {
	repo,
	signal: new AbortController().signal,
	ownerType: "Organization",
} as const;
const first = "/app/installations?per_page=100&page=1";
const second = "/app/installations?per_page=100&page=2";
const association = `/repos/${repo}/installation`;
const next = { link: '<https://elsewhere.invalid/different>; rel="next"' };
async function signed(routes: Record<string, unknown>, signal = base.signal) {
	const calls: string[] = [];
	const invalid: string[] = [];
	const result = await discoverGithub({
		...base,
		signal,
		app: { ...trusted, privateKey: key },
		send: async (request, init) => {
			const url = new URL(String(request));
			const path = url.pathname + url.search;
			calls.push(path);
			const jwt =
				new Headers(init?.headers).get("authorization")?.slice(7) ?? "";
			const [head, body, sig] = jwt.split(".");
			if (
				url.origin !== "https://api.github.com" ||
				url.username ||
				url.password ||
				(init?.method ?? "GET") !== "GET" ||
				init?.redirect !== "error" ||
				init.body ||
				!sig ||
				!verify(
					"RSA-SHA256",
					Buffer.from(`${head}.${body}`),
					pair.publicKey,
					Buffer.from(sig, "base64url"),
				) ||
				JSON.parse(Buffer.from(body, "base64url").toString()).iss !== trusted.id
			)
				invalid.push(path);
			const data = routes[path];
			if (data === undefined) invalid.push(`unexpected ${path}`);
			return data instanceof Response ? data : Response.json(data ?? {});
		},
	});
	assert.deepEqual(invalid, []);
	assert(!JSON.stringify(result).includes("PRIVATE KEY"));
	return { result, calls };
}
test("read only App metadata and the current repository, never initiate a grant", async () => {
	const { result, calls } = await signed({
		"/app": application,
		[association]: installation,
	});
	assert.deepEqual(calls, ["/app", association]);
	assert.equal(result.state, "installed");
	assert.deepEqual(result.app, trusted);
	assert.equal(result.installationId, "5");
	for (const change of [
		{ app_id: 99 },
		{ target_id: 13 },
		{ target_type: "User" },
		{ account: { ...owner, login: "Different" } },
		{ app_slug: "other" },
	]) {
		const probe = await signed({
			"/app": application,
			[association]: { ...installation, ...change },
		});
		assert.equal(probe.result.code, "GITHUB_IDENTITY_MISMATCH");
	}
	const suspended = await signed({
		"/app": application,
		[association]: { ...installation, suspended_at: "2026-02-03T12:00:00Z" },
	});
	assert.equal(suspended.result.state, "suspended");
	const wrong = await signed({
		"/app": { ...application, client_id: "another-client" },
	});
	assert.equal(wrong.result.code, "GITHUB_IDENTITY_MISMATCH");
	assert.deepEqual(wrong.calls, ["/app"]);
	const abort = new AbortController();
	abort.abort();
	assert.deepEqual((await signed({}, abort.signal)).calls, []);
});
test("resolve repository 404 only after signed owner checks and full App pagination", async () => {
	const lookup = async (
		entries: unknown,
		extra: Record<string, unknown> = {},
	) =>
		signed({
			"/app": application,
			[association]: new Response(null, { status: 404 }),
			"/users/widget": owner,
			[first]: entries,
			...extra,
		});
	assert.equal((await lookup([])).result.state, "not-installed");
	const pages = await lookup(Response.json([outsider], { headers: next }), {
		[second]: [{ ...installation, repository_selection: "selected" }],
	});
	assert.deepEqual(pages.calls, [
		"/app",
		association,
		"/users/widget",
		first,
		second,
	]);
	assert.equal(pages.result.state, "needs-access");
	assert.equal(pages.result.installationId, "5");
	assert.equal((await lookup([installation])).result.state, "unknown");
	assert.equal(
		(await lookup([], { "/app": { ...application, installations_count: 1 } }))
			.result.state,
		"unknown",
	);
	assert.equal((await lookup([outsider, outsider])).result.state, "unknown");
	assert.equal(
		(
			await lookup(Response.json([outsider], { headers: next }), {
				[second]: [],
			})
		).result.state,
		"unknown",
	);
	assert.equal(
		(await lookup([], { "/users/widget": { ...owner, login: "another" } }))
			.result.state,
		"unknown",
	);
	for (const status of [401, 403, 404, 429, 500, 503]) {
		const result = await lookup(new Response(null, { status }));
		assert.equal(result.result.state, "unknown");
		assert.equal(result.result.complete, false);
	}
});
const org = "/orgs/Widget/installations?per_page=100&page=1";
const list = (installations: unknown[]) => ({
	total_count: installations.length,
	installations,
});
async function inventory(
	routes: Record<string, unknown>,
	options: Partial<GithubDiscoveryOptions> = {},
) {
	const calls: string[] = [];
	const result = await discoverGithub({
		...base,
		...options,
		inventory: async (path) => {
			calls.push(path);
			const value =
				routes[path] ?? (path === `/repos/${repo}` ? target : undefined);
			if (value === undefined) return new Response(null, { status: 403 });
			return value instanceof Response ? value : Response.json(value);
		},
	});
	return { calls, result };
}
test("even one unbound candidate is not automatically adopted, selected repositories need proof", async () => {
	const only = await inventory({ [org]: list([installation]) });
	assert.equal(only.result.state, "unconfigured");
	assert.equal(only.result.complete, true);
	assert.deepEqual(only.result.candidates, [
		{ id: trusted.id, slug: trusted.slug, installationId: "5" },
	]);
	const selected = { ...installation, repository_selection: "selected" };
	const selectedPath = "/user/installations/5/repositories?per_page=100&page=1";
	for (const [repositories, state] of [
		[[target], "installed"],
		[[], "needs-access"],
		[[{ ...target, id: 8 }], "unknown"],
		[[{ ...target, owner: { ...owner, id: 9 } }], "unknown"],
	] as const) {
		const { result } = await inventory(
			{
				[org]: list([selected]),
				[selectedPath]: { total_count: repositories.length, repositories },
			},
			{ app: trusted },
		);
		assert.equal(result.state, state);
	}
	const secondPage = org.replace("&page=1", "&page=2");
	const entries = await inventory(
		{
			[org]: Response.json(
				{
					total_count: 2,
					installations: [
						{ ...installation, id: 8, app_id: 31, app_slug: "other" },
					],
				},
				{ headers: next },
			),
			[secondPage]: { total_count: 2, installations: [installation] },
		},
		{ app: trusted },
	);
	assert.equal(entries.result.state, "installed");
	assert.deepEqual(entries.calls, [`/repos/${repo}`, org, secondPage]);
	const user = { ...owner, type: "User" };
	const userMissing = await inventory(
		{
			[`/repos/${repo}`]: { ...target, owner: user },
			"/user/installations?per_page=100&page=1": list([]),
		},
		{ ownerType: "User" },
	);
	assert.equal(userMissing.result.complete, false);
});
test("unavailable authority and incomplete inventories cannot prove absence", async () => {
	const absent = await discoverGithub(base);
	assert.equal(absent.state, "unknown");
	assert.equal((await inventory({ [org]: list([]) })).result.complete, true);
	for (const value of [
		{ total_count: 2, installations: [installation] },
		list([installation, installation]),
		list([outsider]),
		Response.json(list([]), { headers: { "x-github-sso": "partial-results" } }),
		Response.json(list([]), { headers: next }),
		new Response(null, { status: 403 }),
		new Response(null, { status: 404 }),
		new Response("truncated"),
	]) {
		const { result } = await inventory({ [org]: value }, { app: trusted });
		assert.equal(result.state, "unknown");
		assert.equal(result.complete, false);
	}
	await fc.assert(
		fc.asyncProperty(
			fc.integer({ min: 1, max: 10000 }),
			fc.boolean(),
			async (offset, bind) => {
				const variants = {
					...installation,
					account: { ...owner, id: owner.id + offset },
					...(bind ? { target_id: owner.id + offset } : {}),
				};
				const { result } = await inventory(
					{ [org]: list([variants]) },
					{ app: trusted },
				);
				assert.equal(result.state, "unknown");
				assert.equal(result.complete, false);
			},
		),
		{ numRuns: 100, seed: 4824 },
	);
});

test("private inventory uses existing read access and excludes the hosting connector", async () => {
	const { inventory: check } = await import("../scripts/github-inventory.mts");
	const connector = {
		...installation,
		app_slug: "chatgpt-codex-connector",
		id: 12,
		app_id: 32,
	};
	const calls: string[] = [];
	const send: typeof fetch = async (url, init) => {
		assert.equal(init?.method, "GET");
		assert.equal(init?.redirect, "error");
		assert.equal(init?.cache, "no-store");
		assert.equal(new Headers(init?.headers).has("authorization"), false);
		const request = new URL(String(url));
		assert.equal(request.origin, "https://api.github.com");
		calls.push(request.pathname);
		if (request.pathname.startsWith("/apps/"))
			return new Response(null, { status: 404 });
		if (request.pathname === "/repos/" + repo) return Response.json(target);
		if (request.pathname === "/orgs/Widget/installations")
			return new Response(null, { status: 403 });
		if (request.pathname === "/user/installations")
			return Response.json(
				list([
					outsider,
					connector,
					{ ...installation, repository_selection: "selected" },
				]),
			);
		if (request.pathname === "/user/installations/5/repositories")
			return Response.json({ total_count: 1, repositories: [target] });
		throw new Error("Unexpected call");
	};
	const state = await check({ repo }, base.signal, send);
	assert.equal(state.state, "unconfigured");
	assert.deepEqual(
		state.candidates?.map((item) => item.slug),
		[trusted.slug],
	);
	assert.equal(state.complete, false);
	assert.deepEqual(calls, [
		"/repos/" + repo,
		"/orgs/Widget/installations",
		"/user/installations",
		"/user/installations/5/repositories",
		"/apps/hobo-ci",
	]);
	assert.equal(
		(await check({ repo, slug: trusted.slug }, base.signal, send)).state,
		"installed",
	);
	assert.equal(
		(await check({ repo, slug: "unobserved" }, base.signal, send)).state,
		"unknown",
	);
	const count = calls.length;
	for (const slug of [
		connector.app_slug,
		"../../foreign",
		"?secret",
		"other/path",
	])
		assert.equal(
			(await check({ repo, slug }, base.signal, send)).state,
			"unknown",
		);
	assert.equal(calls.length, count);
});

test("repository history is evidence of past activity only for an exact bot, relay and repository", async () => {
	const { inventory: check } = await import("../scripts/github-inventory.mts");
	const record = {
		id: 1,
		slug: "example",
		client_id: "Iv1.sample",
		owner,
		external_url: "https://hobo-ci.vercel.app",
		permissions: { organization_self_hosted_runners: "write" },
	};
	const pull = {
		number: 9,
		repository_url: "https://api.github.com/repos/" + repo,
		user: { login: "example[bot]", type: "Bot" },
		pull_request: {},
	};
	for (const [registration, activity, expected] of [
		[record, pull, true],
		[{ ...record, external_url: "https://foreign.invalid" }, pull, false],
		[record, { ...pull, user: { ...pull.user, type: "User" } }, false],
		[
			record,
			{ ...pull, repository_url: "https://api.github.com/repos/other/repo" },
			false,
		],
		[{ ...record, slug: "another" }, pull, false],
	] as const) {
		const result = await check(
			{ repo, slug: "example" },
			base.signal,
			async (url) => {
				const path = new URL(String(url)).pathname;
				if (path === "/apps/example") return Response.json(registration);
				if (path === "/search/issues")
					return Response.json({
						incomplete_results: false,
						items: [activity],
					});
				return new Response(null, { status: 403 });
			},
		);
		assert.equal(!!result.previous, expected);
		if (expected) assert.equal(result.previous?.organizationRunners, true);
		assert.equal(result.state, "unknown");
		assert.equal(result.installationId, undefined);
	}
});
