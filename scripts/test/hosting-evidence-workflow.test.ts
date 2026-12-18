import assert from "node:assert/strict";
import {
	mkdirSync,
	mkdtempSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, it } from "node:test";
import { lintActionsRepository } from "../checks/lint-actions.ts";
import { inspectHostingEvidence } from "../ci/hosting-evidence.mts";
import { relayInputDirs, touchesRelay } from "../ci/relay-inputs.mts";

const credentialFreeBinding = {
	kind: "infisical-cloud-attach",
	endpoint: "https://app.infisical.com",
	projectId: "00000000-0000-0000-0000-000000000001",
	environment: "prod",
	secretPath: "/hobo-ci-relay",
	relayIdentityId: "00000000-0000-0000-0000-000000000002",
	deployIdentityId: "00000000-0000-0000-0000-000000000003",
	vercelTeamId: "team_synthetic",
	claimBundleId: "secret-store:hobo-ci-relay:connect-1",
	claimState: "claimed",
};
const credentialFreeBindingText = `${JSON.stringify(credentialFreeBinding, null, "\t")}\n`;
const binding = {
	...credentialFreeBinding,
	deployProjectId: "proj-deploy",
	deployCredentialIdentityId: "deploy-credential-identity",
	deployOidcSubject:
		"repo:Hobo-Labs@344805935/HoBo@1274791462:environment:hobo-ci-app-credentials",
};
const bindingText = `${JSON.stringify(binding, null, "\t")}\n`;
const workflow = readFileSync(".github/workflows/hosting-evidence.yml", "utf8");
const baseEnv = {
	GITHUB_ACTIONS: "true",
	GITHUB_EVENT_NAME: "workflow_dispatch",
	GITHUB_REPOSITORY: "Hobo-Labs/HoBo",
	GITHUB_REPOSITORY_ID: "1274791462",
	GITHUB_REPOSITORY_OWNER_ID: "344805935",
	GITHUB_REF: "refs/heads/main",
	GITHUB_WORKFLOW_REF:
		"Hobo-Labs/HoBo/.github/workflows/hosting-evidence.yml@refs/heads/main",
	GITHUB_SHA: "a".repeat(40),
	ACTIONS_ID_TOKEN_REQUEST_URL:
		"https://pipelines.actions.githubusercontent.com/run/oidc?request=1",
	ACTIONS_ID_TOKEN_REQUEST_TOKEN: "oidc-request-token",
};

type FakeOptions = Readonly<{
	listStatus?: number;
	metadataDenied?: boolean;
	appId?: string;
}>;
function fakeTransport(options: FakeOptions = {}) {
	const calls: { method: string; url: URL }[] = [];
	const send: typeof fetch = async (resource, init) => {
		const url = new URL(String(resource));
		const method = init?.method ?? "GET";
		calls.push({ method, url });
		assert.equal(init?.redirect, "error");
		const answer = (status: number, body: string) =>
			new Response(body, {
				status,
				headers: { "content-type": "application/json" },
			});
		if (url.hostname === "pipelines.actions.githubusercontent.com") {
			assert.equal(
				url.searchParams.get("audience"),
				"https://github.com/Hobo-Labs",
			);
			return answer(200, JSON.stringify({ value: "a.b.c" }));
		}
		if (url.pathname === "/api/v1/auth/oidc-auth/login")
			return answer(
				200,
				JSON.stringify({
					accessToken: "hidden-access-token",
					expiresIn: 600,
					tokenType: "Bearer",
				}),
			);
		if (url.pathname.startsWith("/api/v1/projects/")) {
			assert.equal(method, "GET");
			if (options.metadataDenied) return answer(403, "{}");
			return answer(
				200,
				JSON.stringify({
					project: {
						id: binding.projectId,
						environments: [{ slug: "prod" }, { slug: "dev" }],
					},
				}),
			);
		}
		if (url.pathname === "/api/v2/folders") {
			assert.equal(method, "GET");
			assert.equal(url.searchParams.get("projectId"), binding.projectId);
			assert.equal(url.searchParams.get("recursive"), "false");
			if (url.searchParams.get("environment") === "dev")
				return answer(403, "{}");
			const path = url.searchParams.get("path");
			return answer(
				200,
				JSON.stringify({
					folders:
						path === "/"
							? [{ name: "hobo-ci-relay" }, { name: "operations" }]
							: [],
				}),
			);
		}
		if (url.pathname === "/api/v4/secrets/HOBO_CI_GITHUB_APP_ID") {
			assert.equal(method, "GET");
			assert.equal(url.searchParams.get("viewSecretValue"), "true");
			assert.equal(url.searchParams.get("secretPath"), "/hobo-ci-relay");
			return answer(
				200,
				JSON.stringify({
					secret: {
						secretKey: "HOBO_CI_GITHUB_APP_ID",
						secretValue: options.appId,
						version: 1,
					},
				}),
			);
		}
		assert.equal(url.pathname, "/api/v4/secrets");
		assert.equal(method, "GET");
		assert.equal(url.searchParams.get("viewSecretValue"), "false");
		assert.equal(url.searchParams.get("recursive"), "false");
		assert.equal(url.searchParams.get("includeImports"), "false");
		assert.equal(url.searchParams.get("expandSecretReferences"), "false");
		if (options.listStatus)
			return answer(
				options.listStatus,
				JSON.stringify({ error: "hidden-access-token" }),
			);
		if (url.searchParams.get("secretPath") === "/operations")
			return answer(
				200,
				JSON.stringify({
					secrets: [
						{ secretKey: "CLOUDFLARE_API_TOKEN", version: 1 },
						{ secretKey: "PRIVATE_UNRELATED_NAME", version: 1 },
					],
				}),
			);
		if (url.searchParams.get("secretPath") === "/")
			return answer(200, JSON.stringify({ secrets: [] }));
		return answer(
			200,
			JSON.stringify({
				secrets: [
					{ secretKey: "HOBO_CI_CONFIG_JSON", version: 2 },
					{ secretKey: "VERCEL_TOKEN", version: 1 },
					...(options.appId
						? [{ secretKey: "HOBO_CI_GITHUB_APP_ID", version: 1 }]
						: []),
					{
						secretKey: "CUSTOM_SECRET_NAME",
						version: 1,
						secretValue: "hidden-provider-secret",
					},
				],
			}),
		);
	};
	return { send, calls };
}

describe("trusted-main hosting evidence", () => {
	it("uses the SDK to sign in and list names without printing credentials, unknown names or readiness claims", async () => {
		const fake = fakeTransport();
		const result = await inspectHostingEvidence({
			env: baseEnv,
			bindingText,
			fetch: fake.send,
		});
		assert.deepEqual(result, {
			status: "observed",
			storeAccess: "names-only",
			knownNamesPresent: ["HOBO_CI_CONFIG_JSON", "VERCEL_TOKEN"],
			scopeDiscovery: "partial",
			knownLocations: [
				{
					environment: "prod",
					path: "/hobo-ci-relay",
					names: ["HOBO_CI_CONFIG_JSON", "VERCEL_TOKEN"],
				},
				{
					environment: "prod",
					path: "/operations",
					names: ["CLOUDFLARE_API_TOKEN"],
				},
			],
			ciCanDeploy: "not-evaluated",
			cdCanDeploy: "not-evaluated",
		});
		assert.equal(
			fake.calls.filter(
				({ url }) => url.pathname === "/api/v1/auth/oidc-auth/login",
			).length,
			1,
		);
		assert.equal(
			fake.calls.every(
				({ method, url }) =>
					method === "GET" ||
					(method === "POST" &&
						url.pathname === "/api/v1/auth/oidc-auth/login"),
			),
			true,
		);
		const output = JSON.stringify(result);
		for (const secret of [
			"oidc-request-token",
			"hidden-access-token",
			"hidden-provider-secret",
			"CUSTOM_SECRET_NAME",
			"PRIVATE_UNRELATED_NAME",
		]) {
			assert.equal(output.includes(secret), false);
		}
	});

	it("reads only the public numeric GitHub App ID from the original enrolled folder", async () => {
		const fake = fakeTransport({ appId: "5497843" });
		const result = await inspectHostingEvidence({
			env: baseEnv,
			bindingText,
			fetch: fake.send,
		});
		assert.equal(result.ciGithubAppId, "5497843");
		assert.equal(
			fake.calls.filter(({ url }) =>
				url.pathname.startsWith("/api/v4/secrets/"),
			).length,
			1,
		);
		const bad = await inspectHostingEvidence({
			env: baseEnv,
			bindingText,
			fetch: fakeTransport({ appId: "not-a-public-id-secret" }).send,
		});
		assert.equal(bad.ciGithubAppId, undefined);
		assert.equal(JSON.stringify(bad).includes("not-a-public-id-secret"), false);
	});

	it("does not guess folders or environments when provider metadata is denied", async () => {
		const fake = fakeTransport({ metadataDenied: true });
		const result = await inspectHostingEvidence({
			env: baseEnv,
			bindingText,
			fetch: fake.send,
		});
		assert.equal(result.status, "observed");
		assert.equal(result.scopeDiscovery, "unavailable");
		assert.equal(
			fake.calls.filter(({ url }) => url.pathname === "/api/v2/folders").length,
			0,
		);
		assert.equal(
			fake.calls.filter(({ url }) => url.pathname === "/api/v4/secrets").length,
			1,
		);
	});

	it("refuses non-main, wrong repository, wrong workflow, and untrusted OIDC origins before any request", async () => {
		for (const changed of [
			{ GITHUB_REF: "refs/heads/branch" },
			{ GITHUB_EVENT_NAME: "push" },
			{ GITHUB_REPOSITORY_ID: "999" },
			{
				GITHUB_WORKFLOW_REF:
					"Hobo-Labs/HoBo/.github/workflows/other.yml@refs/heads/main",
			},
			{ ACTIONS_ID_TOKEN_REQUEST_URL: "https://attacker.example/oidc" },
		]) {
			const fake = fakeTransport();
			const result = await inspectHostingEvidence({
				env: { ...baseEnv, ...changed },
				bindingText,
				fetch: fake.send,
			});
			assert.equal(result.status, "unavailable");
			assert.equal(fake.calls.length, 0);
		}
	});

	it("rejects foreign or unclaimed stores without contacting them", async () => {
		for (const change of [
			{ endpoint: "https://foreign.example" },
			{ claimState: "pending" },
		]) {
			const fake = fakeTransport();
			const foreign = { ...binding, ...change };
			const result = await inspectHostingEvidence({
				env: baseEnv,
				bindingText: JSON.stringify(foreign),
				fetch: fake.send,
			});
			assert.equal(result.status, "unavailable");
			assert.equal(fake.calls.length, 0);
		}
	});

	it("keeps read-only evidence available from a claimed credential-free binding without admitting it to deploy", async () => {
		const fake = fakeTransport();
		const result = await inspectHostingEvidence({
			env: baseEnv,
			bindingText: credentialFreeBindingText,
			fetch: fake.send,
		});
		assert.equal(result.status, "observed");
		assert.equal(result.storeAccess, "names-only");
		assert.deepEqual(result.knownNamesPresent, [
			"HOBO_CI_CONFIG_JSON",
			"VERCEL_TOKEN",
		]);
		assert.ok(fake.calls.length > 0);
	});

	it("refuses a malformed binding", async () => {
		for (const removed of ["deployProjectId", "deployOidcSubject"]) {
			const malformed = Object.fromEntries(
				Object.entries(binding).filter(([key]) => key !== removed),
			);
			const fake = fakeTransport();
			const result = await inspectHostingEvidence({
				env: baseEnv,
				bindingText: JSON.stringify(malformed),
				fetch: fake.send,
			});
			assert.equal(result.status, "unavailable");
			assert.equal(fake.calls.length, 0);
		}
	});

	it("makes at most one names request and never falls through after provider refusal", async () => {
		const fake = fakeTransport({ listStatus: 401 });
		const result = await inspectHostingEvidence({
			env: baseEnv,
			bindingText,
			fetch: fake.send,
		});
		assert.equal(result.status, "unavailable");
		assert.equal(fake.calls.length, 3);
		assert.equal(JSON.stringify(result).includes("hidden-access-token"), false);
	});

	it("limits the workflow to manual main runs and does not trigger the relay deploy gate", () => {
		assert.match(workflow, /on:\n {2}workflow_dispatch:/u);
		assert.doesNotMatch(workflow, /\n {2}(push|pull_request|schedule):/u);
		assert.match(workflow, /github\.ref == 'refs\/heads\/main'/u);
		assert.match(workflow, /github\.repository == 'Hobo-Labs\/HoBo'/u);
		assert.match(workflow, /contents: read\n {2}id-token: write/u);
		assert.match(workflow, /persist-credentials: false/u);
		assert.match(
			workflow,
			/node --experimental-strip-types --no-warnings scripts\/ci\/hosting-evidence\.mts/u,
		);
		assert.doesNotMatch(
			workflow,
			/\b(curl|wget|adopt|ci up|cd up|deployments: write|contents: write)\b/u,
		);
		const inputDirs = relayInputDirs(readFileSync("pnpm-lock.yaml", "utf8"));
		assert.equal(
			touchesRelay(
				[
					".github/workflows/hosting-evidence.yml",
					"scripts/ci/hosting-evidence.mts",
					"scripts/test/hosting-evidence-workflow.test.ts",
					"scripts/checks/lint-actions.ts",
					"docs/ci/hosting-evidence.md",
				],
				inputDirs,
			),
			false,
		);
	});

	it("the workflow linter rejects a changed hosting observation recipe", async () => {
		const root = mkdtempSync(join(tmpdir(), "hobo-hosting-evidence-lint-"));
		try {
			const dir = join(root, ".github", "workflows");
			mkdirSync(dir, { recursive: true });
			const file = join(dir, "hosting-evidence.yml");
			writeFileSync(file, workflow);
			assert.equal((await lintActionsRepository(root)).exitCode, 0);
			writeFileSync(
				file,
				workflow.replace(
					"HoBo hosting evidence (read-only)",
					"Changed hosting evidence",
				),
			);
			const altered = await lintActionsRepository(root);
			assert.notEqual(altered.exitCode, 0);
			assert.match(altered.stderr, /differs from its reviewed recipe/u);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});
});
