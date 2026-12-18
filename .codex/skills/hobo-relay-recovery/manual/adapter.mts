import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import {
	chmodSync,
	cpSync,
	mkdirSync,
	mkdtempSync,
	rmSync,
	symlinkSync,
	writeFileSync,
} from "node:fs";
import { createRequire } from "node:module";
import { homedir, tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const here = fileURLToPath(import.meta.url);
const root = fileURLToPath(new URL("../../../../", import.meta.url));
const marker = "synthetic-owner-test-fixture";
async function child() {
	assert.equal(homedir(), process.cwd());
	assert.equal(tmpdir(), homedir());
	const repo = join(homedir(), "fixture");
	const cwd = join(repo, "apps/relay");
	mkdirSync(cwd, { recursive: true });
	for (const file of ["src", "deploy", "package.json"])
		cpSync(join(root, "apps/relay", file), join(cwd, file), {
			recursive: true,
		});
	writeFileSync(join(repo, ".gitignore"), "node_modules\n");
	symlinkSync(
		join(root, "apps/relay/node_modules"),
		join(cwd, "node_modules"),
		"dir",
	);
	const git = (...args: string[]) =>
		execFileSync("git", args, { cwd: repo, encoding: "utf8" }).trim();
	git("init", "-q");
	git("add", ".");
	git(
		"-c",
		"user.name=Fixture",
		"-c",
		"user.email=fixture@example.test",
		"commit",
		"-qm",
		"fixture",
	);
	const revision = git("rev-parse", "HEAD");
	const { recoverRelay, githubOwner } = await import("../scripts/adapter.mts");
	const { saveDeviceStore, hasDeviceStore, forgetDeviceStore } = await import(
		"../../../../apps/cli/dist/owner-device-store.js"
	);
	const load = createRequire(join(root, "apps/cli/dist/index.js"));
	const { createTrustedVault } = await import(load.resolve("@hobo-labs/core"));
	let prompts = 0,
		requests = 0;
	let status = 404;
	let writer = false;
	let droppedWrites = 0;
	let dropReply = false;
	let grant = false;
	let deployment = false;
	let revocations = 0;
	const deposited: Record<string, string> = {};
	let sources: Record<string, string> = {};
	const observed: string[] = [];
	globalThis.fetch = async (input, init) => {
		const request = new Request(input, init);
		const url = new URL(request.url);
		requests++;
		observed.push(request.method + " " + url.pathname);
		if (url.origin !== "https://app.infisical.com")
			throw new Error("Unexpected origin");
		if (
			writer &&
			request.method === "POST" &&
			url.pathname === "/api/v1/auth/universal-auth/login"
		) {
			assert(!grant);
			grant = true;
			return Response.json({
				accessToken: "synthetic-write-token-0123456789",
				expiresIn: 600,
				accessTokenMaxTTL: 600,
				tokenType: "Bearer",
			});
		}
		if (writer && grant && url.pathname === "/api/v1/auth/token/revoke") {
			assert.equal(
				(await request.json()).accessToken,
				"synthetic-write-token-0123456789",
			);
			revocations++;
			grant = false;
			return Response.json({});
		}
		if (
			writer &&
			grant &&
			request.headers.get("authorization") ===
				"Bearer synthetic-write-token-0123456789"
		) {
			const name = url.pathname.split("/").at(-1);
			assert(name && request.method === "PATCH");
			const value = await request.json();
			assert.equal(value.secretPath, "/hobo-ci-relay");
			deposited[name] = value.secretValue;
			if (dropReply) {
				droppedWrites++;
				throw new Error(marker);
			}
			return Response.json({ secret: { secretKey: name, version: 1 } });
		}
		if (
			request.method !== "GET" ||
			request.headers.get("authorization") !== "Bearer " + marker
		)
			throw new Error("Unexpected provider request");
		if (status === 200) {
			if (url.pathname.endsWith("/HOBO_CI_SECRET_STORE_BINDING")) {
				const binding = {
					kind: "infisical-cloud-attach",
					endpoint: url.origin,
					projectId: "00000000-0000-0000-0000-000000000001",
					environment: "prod",
					secretPath: "/hobo-ci-relay",
					relayIdentityId: "00000000-0000-0000-0000-000000000002",
					deployIdentityId: "00000000-0000-0000-0000-000000000003",
					vercelTeamId: "team_hobo",
					claimBundleId: "secret-store:hobo-ci-relay:connect-1",
					claimState: "claimed",
				};
				return Response.json({
					secret: {
						secretKey: "HOBO_CI_SECRET_STORE_BINDING",
						secretValue: JSON.stringify(binding),
						version: 1,
					},
				});
			}
			if (url.pathname.endsWith("/api/v4/secrets"))
				return Response.json({
					secrets: Object.entries(deposited).map(
						([secretKey, secretValue]) => ({
							secretKey,
							secretValue,
							version: 1,
						}),
					),
				});
			const name = url.pathname.split("/").at(-1);
			assert(name);
			const value =
				name === "HOBO_CD_VERCEL_TOKEN" && deployment
					? marker
					: writer
						? sources[name]
						: undefined;
			return value
				? Response.json({
						secret: { secretKey: name, secretValue: value, version: 1 },
					})
				: Response.json({}, { status: 404 });
		}
		return Response.json({ message: marker }, { status });
	};
	let verified = true;
	const options = {
		confirmInstallation: async () => verified,
		cwd,
		revision,
		signal: new AbortController().signal,
		request: async () => {
			prompts++;
			return { action: "cancel" };
		},
	};
	const check = async (
		code: string,
		mode: "probe" | "repair" | "deploy" = "probe",
	) => {
		const result = await recoverRelay({ ...options, mode });
		assert(!JSON.stringify(result).includes(marker));
		assert.equal(result.code, code);
		assert.equal(prompts, 0);
		return result;
	};
	await check("HOBO_OWNER_REUSE_UNAVAILABLE");
	const vault = createTrustedVault();
	vault.put("BWS_ACCESS_TOKEN", marker);
	saveDeviceStore(
		cwd,
		{
			HOBO_SECRET_STORE: "bitwarden",
			BWS_SERVER: "us",
			BITWARDEN_STORAGE: "secrets-manager",
			BWS_PROJECT_ID: "synthetic",
		},
		vault,
	);
	vault.clear();
	await check("HOBO_OWNER_PROVIDER_REJECTED");
	assert.equal(requests, 0);
	const guards = join(homedir(), "state/hobo/owner-write-guards");
	chmodSync(guards, 0o755);
	try {
		await check("HOBO_OWNER_PERSISTENCE_UNAVAILABLE");
	} finally {
		chmodSync(guards, 0o700);
	}
	const org = "00000000-0000-4000-8000-000000000001";
	const collection = "00000000-0000-4000-8000-000000000002";
	const device = "00000000-0000-4000-8000-000000000003";
	const key = Buffer.alloc(64, 7);
	vault.put("BW_CLIENTID", "user." + org);
	vault.put("BW_CLIENTSECRET", "syntheticvaultsecret1234");
	vault.put("BITWARDEN_ORG_KEY", key.toString("base64"));
	saveDeviceStore(
		cwd,
		{
			HOBO_SECRET_STORE: "bitwarden",
			BWS_SERVER: "us",
			BITWARDEN_STORAGE: "vault",
			BWS_ORGANIZATION_ID: org,
			BITWARDEN_COLLECTION_ID: collection,
			BITWARDEN_DEVICE_ID: device,
		},
		vault,
	);
	vault.clear();
	const { encryptEncString } = await import(
		"../../../../apps/ci/dist/bitwarden-crypto.js"
	);
	const infisical = globalThis.fetch;
	const projection = {
		kind: "bitwarden-oidc",
		endpoint: "https://reader.example.test",
		vercelTeamId: "team_hobo",
		vercelTeamSlug: "hobo",
		vercelProjectId: "prj_hobo",
		vercelProjectName: "hobo-ci",
		environment: "production",
	};
	const notes: Record<string, string> = { HOBO_CI_GITHUB_APP_ID: "5423" };
	let refused = false;
	const reads: string[] = [];
	globalThis.fetch = async (input, init) => {
		const request = new Request(input, init);
		reads.push(request.method + " " + request.url);
		if (request.url === "https://identity.bitwarden.com/connect/token") {
			assert.equal(request.method, "POST");
			const body = new URLSearchParams(await request.text());
			assert.equal(body.get("deviceIdentifier"), device);
			assert.equal(body.get("grant_type"), "client_credentials");
			return refused
				? new Response(null, { status: 403 })
				: Response.json({ access_token: marker });
		}
		assert.equal(
			request.url,
			"https://api.bitwarden.com/sync?excludeDomains=true",
		);
		assert.equal(request.method, "GET");
		assert.equal(request.headers.get("authorization"), "Bearer " + marker);
		return Response.json({
			ciphers: Object.entries(notes).map(([name, value]) => ({
				id: name,
				type: 2,
				organizationId: org,
				collectionIds: [collection],
				revisionDate: "2026-06-01T00:00:00Z",
				name: encryptEncString(name, key),
				notes: encryptEncString(value, key),
			})),
		});
	};
	try {
		assert(
			(await check("HOBO_CI_SECRET_STORE_NOT_CONNECTED", "repair")).session,
		);
		notes.HOBO_CI_SECRET_STORE_BINDING = JSON.stringify(projection);
		assert(
			(await check("HOBO_CI_RELAY_PROJECTION_REQUIRED", "deploy")).session,
		);
		const access = await githubOwner(options);
		assert(access);
		try {
			assert.equal(await access.read("HOBO_CI_GITHUB_APP_ID"), "5423");
			assert.equal(access.canCreate, false);
			await access.check();
			notes.HOBO_CI_GITHUB_APP_ID = "5424";
			await assert.rejects(access.check(), /APP_CHANGED/);
		} finally {
			await access.close();
		}
		notes.HOBO_CI_SECRET_STORE_BINDING = JSON.stringify({
			...projection,
			endpoint: "http://invalid",
		});
		await check("HOBO_CI_SECRET_STORE_BINDING_INVALID");
		refused = true;
		await check("HOBO_OWNER_PROVIDER_REJECTED");
		assert(hasDeviceStore(cwd));
		assert(
			reads.length > 0 &&
				reads.every(
					(path) =>
						path === "POST https://identity.bitwarden.com/connect/token" ||
						path === "GET https://api.bitwarden.com/sync?excludeDomains=true",
				),
		);
	} finally {
		globalThis.fetch = infisical;
		key.fill(0);
	}
	vault.put("INFISICAL_TOKEN", marker);
	saveDeviceStore(
		cwd,
		{
			HOBO_SECRET_STORE: "infisical",
			INFISICAL_PROJECT_ID: "00000000-0000-0000-0000-000000000001",
			INFISICAL_ENVIRONMENT: "prod",
			INFISICAL_SECRET_PATH: "/owner",
		},
		vault,
	);
	vault.clear();
	assert(hasDeviceStore(cwd));
	assert.equal(
		(await check("HOBO_CI_SECRET_STORE_NOT_CONNECTED")).session,
		true,
	);
	status = 403;
	await check("HOBO_OWNER_PROVIDER_REJECTED", "repair");
	status = 503;
	await check("HOBO_OWNER_PROVIDER_UNAVAILABLE", "deploy");
	status = 200;
	const missing = await check("HOBO_CI_RELAY_CONFIG_INCOMPLETE");
	assert.equal(missing.missing.length, 10);
	await check("HOBO_CI_RELAY_WRITER_UNAVAILABLE", "repair");
	assert(hasDeviceStore(cwd));
	assert(observed.every((path) => path.startsWith("GET ")));
	const fixture = await import(
		new URL("../../../../apps/relay/test/stateless-harness.ts", import.meta.url)
			.href
	);
	sources = {
		...fixture.relayEntries(Date.now(), "synthetic-control-".repeat(3)),
		INFISICAL_WRITER_CLIENT_ID: "fixture",
		INFISICAL_WRITER_CLIENT_SECRET: marker,
	};
	writer = true;
	deployment = true;
	verified = false;
	await check("HOBO_CI_GITHUB_APP_SETUP_REQUIRED", "repair");
	assert.equal(Object.keys(deposited).length, 0);
	verified = true;
	const appKey = "HOBO_CI_GITHUB_APP_ID";
	const originalApp = sources[appKey];
	delete sources[appKey];
	await check("HOBO_CI_GITHUB_APP_SETUP_REQUIRED", "repair");
	assert.equal(Object.keys(deposited).length, 0);
	const clientKey = "HOBO_CI_GITHUB_APP_CLIENT_ID";
	const originalClient = sources[clientKey];
	delete sources[clientKey];
	const filled = await recoverRelay({
		...options,
		mode: "repair",
		verifiedField: (key) =>
			key === appKey
				? originalApp
				: key === clientKey
					? originalClient
					: undefined,
	});
	assert.equal(filled.code, "HOBO_CI_RELAY_CONFIG_REPAIRED");
	assert.equal(deposited[appKey], originalApp);
	assert.equal(deposited[clientKey], originalClient);
	assert.equal(prompts, 0);
	sources[appKey] = originalApp;
	sources[clientKey] = originalClient;
	assert.equal(revocations, 1);
	assert.deepEqual(Object.keys(deposited).sort(), [...missing.missing].sort());
	assert.equal(deposited.HOBO_CI_PUBLIC_URL, "https://hobo-ci.vercel.app");
	writer = false;
	await check("HOBO_CI_RELAY_CONFIG_READY");
	deployment = false;
	await check("HOBO_CI_DEPLOY_AUTH_REQUIRED", "deploy");
	deployment = true;
	verified = false;
	await check("HOBO_CI_GITHUB_APP_SETUP_REQUIRED", "deploy");
	verified = true;
	let approvals = 0;
	const declined = await recoverRelay({
		...options,
		mode: "deploy",
		request: async (_method, params) => {
			assert(JSON.stringify(params.requestedSchema).includes("approved"));
			approvals++;
			return { action: "decline" };
		},
	});
	assert.equal(declined.code, "HOBO_OWNER_CONSENT_DECLINED");
	assert.equal(approvals, 1);
	assert(hasDeviceStore(cwd));
	writer = true;
	const original = sources.HOBO_CI_CONFIG_JSON;
	delete deposited.HOBO_CI_CONFIG_JSON;
	delete sources.HOBO_CI_CONFIG_JSON;
	let forms = 0;
	for (const outcome of ["injected", "accepted"]) {
		const repaired = await recoverRelay({
			...options,
			mode: "repair",
			request: async (method, params) => {
				assert.equal(method, "elicitation/create");
				assert(!JSON.stringify(params).includes(marker));
				const schema = JSON.parse(JSON.stringify(params.requestedSchema));
				assert.deepEqual(Object.keys(schema.properties), [
					"HOBO_CI_CONFIG_JSON",
				]);
				assert.deepEqual(schema.required, ["HOBO_CI_CONFIG_JSON"]);
				forms++;
				const content: Record<string, string> = {
					HOBO_CI_CONFIG_JSON: original,
				};
				if (outcome === "injected") content.writerClientId = "unexpected";
				return { action: "accept", content };
			},
		});
		if (outcome === "injected") {
			assert.equal(repaired.code, "HOBO_CI_RELAY_CONFIG_INCOMPLETE");
			assert.equal(revocations, 1);
		} else {
			assert.equal(repaired.status, "repaired");
			assert.equal(revocations, 2);
		}
	}
	assert.equal(forms, 2);
	writer = false;
	forgetDeviceStore(cwd);
	const { ownerLocator, saveOwnerSignInCache, scopeForOwnerProject } =
		await import("../../../../apps/ci/dist/index.js");
	await ownerLocator({ cwd }).write({
		HOBO_SECRET_STORE: "infisical",
		INFISICAL_PROJECT_ID: "00000000-0000-0000-0000-000000000001",
		INFISICAL_ENVIRONMENT: "prod",
		INFISICAL_SECRET_PATH: "/owner",
	});
	vault.put("INFISICAL_TOKEN", marker);
	saveOwnerSignInCache(scopeForOwnerProject("ci", cwd), vault);
	vault.clear();
	await check("HOBO_CI_RELAY_CONFIG_READY");
	writeFileSync(join(cwd, "untracked"), "fixture");
	await check("HOBO_OWNER_CHECKOUT_CHANGED", "repair");
	rmSync(join(cwd, "untracked"));
	writer = true;
	dropReply = true;
	delete deposited.HOBO_CI_PUBLIC_URL;
	const lost = await check("HOBO_CI_RELAY_CONFIG_WRITE_UNVERIFIED", "repair");
	assert.equal(lost.status, "uncertain");
	assert.equal(droppedWrites, 1);
	assert.equal(revocations, 3);
	assert.equal(deposited.HOBO_CI_PUBLIC_URL, "https://hobo-ci.vercel.app");
	const retry = await recoverRelay({ ...options, mode: "repair" });
	assert(retry.status === "uncertain" || retry.status === "blocked");
	assert.equal(droppedWrites, 1);
	assert.equal(prompts, 0);
	console.log(
		JSON.stringify({
			requests,
			signInPrompts: prompts,
			approvals,
			forms,
			repaired: Object.keys(deposited).length,
			revocations,
			droppedWrites,
		}),
	);
}
if (process.argv[2] === "fixture") {
	await child();
} else {
	const home = mkdtempSync(join(tmpdir(), "relay-test-"));
	try {
		const stdout = execFileSync(process.execPath, [here, "fixture"], {
			timeout: 120000,
			cwd: home,
			env: {
				HOME: home,
				TMPDIR: home,
				XDG_CONFIG_HOME: join(home, "config"),
				XDG_STATE_HOME: join(home, "state"),
				PATH: [dirname(process.execPath), "/usr/bin", "/bin"].join(":"),
			},
			stdio: ["ignore", "pipe", "pipe"],
			encoding: "utf8",
		});
		assert(!stdout.includes(marker));
		console.log(stdout.trim());
	} finally {
		rmSync(home, { recursive: true, force: true });
	}
}
