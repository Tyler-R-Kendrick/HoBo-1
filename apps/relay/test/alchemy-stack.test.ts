import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createTrustedVault, type TrustedVault } from "@hobo/core";
import { createSecretlessStackSecrets } from "@hobo/iac-alchemy/environments";
import { createAlchemyTestHarness } from "@hobo/iac-alchemy/test-harness";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { createRelayVercelClient } from "../deploy/alchemy-client.js";
import {
	RELAY_STACK,
	relayAlchemyProgram,
	relayAlchemyProviders,
	relayTargetForStage,
} from "../deploy/alchemy-stack.js";
import {
	loadRelayOwnerCredentials,
	type RelayOwnerStoreOpener,
} from "../deploy/owner-credentials.js";
import type { PinnedGitSource } from "../src/ship/index.js";

const COMMIT = "a".repeat(40);
const TEAM = "team_relaytest";
const TOKEN = "synthetic-relay-deploy-key";
const BINDING_ENTRY = "HOBO_CI_SECRET_STORE_BINDING";

function bindingText(teamId: string): string {
	return JSON.stringify({
		kind: "infisical-cloud-attach",
		endpoint: "https://app.infisical.com",
		projectId: "relay-project",
		environment: "prod",
		secretPath: "/hobo-ci-relay",
		relayIdentityId: "relay-identity",
		deployIdentityId: "deploy-identity",
		vercelTeamId: teamId,
		claimBundleId: "relay-claims",
		claimState: "pending",
	});
}

function opener(input: {
	readonly cd?: Readonly<Record<string, string>>;
	readonly ci?: Readonly<Record<string, string>>;
	readonly calls?: string[];
}): RelayOwnerStoreOpener {
	return async (family: "ci" | "cd", _vault: TrustedVault) => {
		input.calls?.push(family);
		const entries = family === "cd" ? input.cd : input.ci;
		if (entries === undefined) return { chosen: false, opened: undefined };
		const port = {
			access: async (name: string) =>
				entries[name] === undefined
					? { status: "not-found" }
					: { status: "ok", material: entries[name] },
		};
		return {
			chosen: true,
			opened: { port } as never,
		};
	};
}

function fakeVercel(log: string[]) {
	return async (url: string | URL | Request, init?: RequestInit) => {
		const target = new URL(String(url));
		const method = init?.method ?? "GET";
		log.push(`${method} ${target.pathname}`);
		expect(target.searchParams.get("teamId")).toBe(TEAM);
		const headers = new Headers(init?.headers);
		expect(headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
		if (method === "GET" && target.pathname === "/v9/projects/hobo-ci")
			return Response.json({
				id: "prj_relay",
				name: "hobo-ci",
				accountId: TEAM,
			});
		if (method === "POST" && target.pathname === "/v13/deployments") {
			const body = JSON.parse(String(init?.body));
			log.push(`deploy ${body.target ?? "preview"} ${body.files.length}`);
			expect(body.projectSettings.rootDirectory).toBe("apps/relay");
			expect(body.meta.hoboSourceCommit).toBe(COMMIT);
			return Response.json({ id: "dpl_relay1", url: "hobo-ci-a1.vercel.app" });
		}
		if (method === "GET" && target.pathname === "/v13/deployments/dpl_relay1")
			return Response.json({
				id: "dpl_relay1",
				projectId: "prj_relay",
				target: null,
				readyState: "READY",
				meta: { hoboSourceCommit: COMMIT },
			});
		return new Response("unexpected", { status: 500 });
	};
}

const source = (_cwd: string, commit: string): PinnedGitSource => ({
	commit,
	files: [
		{
			path: "apps/relay/package.json",
			mode: "100644",
			content: Buffer.from("{}"),
		},
	],
});

describe("relay Alchemy stack", () => {
	function isolatedAlchemyHome(): string {
		const directory = mkdtempSync(join(tmpdir(), "relay-alchemy-"));
		vi.stubEnv("ALCHEMY_HOME", join(directory, "alchemy"));
		onTestFinished(() => {
			vi.unstubAllEnvs();
			rmSync(directory, { recursive: true, force: true });
		});
		return directory;
	}

	it("maps production stages to the production target and all others to preview", () => {
		expect(relayTargetForStage("production")).toBe("production");
		expect(relayTargetForStage("prod")).toBe("production");
		expect(relayTargetForStage("preview")).toBe("preview");
		expect(relayTargetForStage("pr-12")).toBe("preview");
	});

	it("deploys the pinned relay commit as a preview through owner-store credentials and retains it on destroy", async () => {
		const log: string[] = [];
		const harness = createAlchemyTestHarness({
			providers: relayAlchemyProviders({
				cwd: "/repository",
				home: isolatedAlchemyHome(),
				open: opener({
					cd: { HOBO_CD_VERCEL_TOKEN: TOKEN },
					ci: { [BINDING_ENTRY]: bindingText(TEAM) },
				}),
				fetch: fakeVercel(log) as typeof fetch,
				source,
				sleep: async () => {},
			}),
			stage: "preview",
			secrets: createSecretlessStackSecrets([]),
		});
		await harness.withProviderSession(async (session) => {
			const deployed = await session.deploy(
				RELAY_STACK,
				relayAlchemyProgram(COMMIT),
			);
			expect(deployed.outputs).toMatchObject({
				projectId: "prj_relay",
				deploymentId: "dpl_relay1",
				url: "https://hobo-ci-a1.vercel.app",
				target: "preview",
				commit: COMMIT,
			});
			const before = log.length;
			await deployed.destroy();
			expect(log.length).toBe(before);
		});
		expect(log).toEqual([
			"GET /v9/projects/hobo-ci",
			"POST /v13/deployments",
			"deploy preview 1",
			"GET /v13/deployments/dpl_relay1",
		]);
	});

	it("refuses an artifact digest that is not a full commit SHA", async () => {
		const harness = createAlchemyTestHarness({
			providers: relayAlchemyProviders({
				cwd: "/repository",
				home: isolatedAlchemyHome(),
				open: opener({
					cd: { HOBO_CD_VERCEL_TOKEN: TOKEN },
					ci: { [BINDING_ENTRY]: bindingText(TEAM) },
				}),
				fetch: fakeVercel([]) as typeof fetch,
				source,
			}),
			stage: "preview",
			secrets: createSecretlessStackSecrets([]),
		});
		await harness.withProviderSession(async (session) => {
			await expect(
				session.deploy(RELAY_STACK, relayAlchemyProgram("main")),
			).rejects.toThrow();
		});
	});
});

describe("relay owner credentials", () => {
	it("reads the deploy credential and the relay binding's team from the owner's store", async () => {
		const calls: string[] = [];
		const credentials = await loadRelayOwnerCredentials(
			opener({
				cd: { HOBO_CD_VERCEL_TOKEN: TOKEN },
				ci: { [BINDING_ENTRY]: bindingText(TEAM) },
				calls,
			}),
		);
		expect(credentials.token).toBe(TOKEN);
		expect(credentials.teamId).toBe(TEAM);
		expect(calls).toEqual(["cd", "ci"]);
	});

	it("refuses when the owner's store is not connected", async () => {
		await expect(loadRelayOwnerCredentials(opener({}))).rejects.toMatchObject({
			code: "HOBO_RELAY_OWNER_STORE_UNOPENED",
		});
	});

	it("refuses without a deploy credential or a relay binding", async () => {
		await expect(
			loadRelayOwnerCredentials(opener({ cd: {}, ci: {} })),
		).rejects.toMatchObject({ code: "HOBO_RELAY_DEPLOY_CREDENTIAL_MISSING" });
		await expect(
			loadRelayOwnerCredentials(
				opener({ cd: { HOBO_CD_VERCEL_TOKEN: TOKEN }, ci: {} }),
			),
		).rejects.toMatchObject({ code: "HOBO_RELAY_BINDING_MISSING" });
		await expect(
			loadRelayOwnerCredentials(
				opener({
					cd: { HOBO_CD_VERCEL_TOKEN: TOKEN },
					ci: { [BINDING_ENTRY]: bindingText("") },
				}),
			),
		).rejects.toMatchObject({ code: "HOBO_RELAY_BINDING_MISSING" });
	});

	it("drops the credentials it read from its run vault", async () => {
		const vaults: TrustedVault[] = [];
		const open = opener({
			cd: { HOBO_CD_VERCEL_TOKEN: TOKEN },
			ci: { [BINDING_ENTRY]: bindingText(TEAM) },
		});
		await loadRelayOwnerCredentials(async (family, vault) => {
			vaults.push(vault);
			return open(family, vault);
		});
		expect(vaults[0]?.names()).toEqual([]);
		expect(createTrustedVault().names()).toEqual([]);
	});
});

describe("relay Alchemy client", () => {
	it("bundles the owner's binding into a production deployment and stops on a failed build", async () => {
		const paths: string[] = [];
		const client = createRelayVercelClient({
			cwd: "/repository",
			home: mkdtempSync(join(tmpdir(), "relay-alchemy-")),
			credentials: async () => ({
				token: TOKEN,
				teamId: TEAM,
				binding: bindingText(TEAM),
			}),
			source,
			fetch: (async (url: string | URL | Request, init?: RequestInit) => {
				const target = new URL(String(url));
				if (init?.method === "POST") {
					const body = JSON.parse(String(init.body));
					expect(body.target).toBe("production");
					expect(body.autoAssignCustomDomains).toBe(false);
					for (const file of body.files) paths.push(file.file);
					return Response.json({
						id: "dpl_relay2",
						url: "hobo-ci-b2.vercel.app",
					});
				}
				expect(target.pathname).toBe("/v13/deployments/dpl_relay2");
				return Response.json({
					id: "dpl_relay2",
					projectId: "prj_relay",
					target: "production",
					readyState: "ERROR",
					meta: { hoboSourceCommit: COMMIT },
				});
			}) as typeof fetch,
		});
		await expect(
			client.deployService({
				projectId: "prj_relay",
				serviceName: "hobo-ci",
				artifactDigest: COMMIT,
				runtime: "nodejs24.x",
				regions: ["iad1"],
				target: "production",
				authorizationHeader: `Bearer ${TOKEN}`,
			}),
		).rejects.toMatchObject({ code: "HOBO_RELAY_DEPLOY_NOT_READY" });
		expect(paths).toEqual([
			"apps/relay/package.json",
			"apps/relay/deploy/secret-store.binding.json",
		]);
	});
});

describe("relay Alchemy project", () => {
	it.each([404, 403, 429, 503, 200])(
		"only creates after a missing project (lookup %i)",
		async (status) => {
			const calls: string[] = [];
			const client = createRelayVercelClient({
				cwd: "/repository",
				home: mkdtempSync(join(tmpdir(), "relay-alchemy-")),
				credentials: async () => ({
					token: TOKEN,
					teamId: TEAM,
					binding: bindingText(TEAM),
				}),
				fetch: (async (url: string | URL | Request, init?: RequestInit) => {
					const target = new URL(String(url));
					calls.push(`${init?.method ?? "GET"} ${target.pathname}`);
					if (init?.method === "POST") {
						expect(JSON.parse(String(init.body))).toEqual({ name: "hobo-ci" });
						return Response.json({ id: "prj_created" });
					}
					return new Response("{}", { status });
				}) as typeof fetch,
			});
			const upsert = client.upsertProject({
				name: "hobo-ci",
				framework: "other",
				regions: ["iad1"],
				gitLink: "disabled",
				authorizationHeader: `Bearer ${TOKEN}`,
			});
			if (status !== 404) {
				await expect(upsert).rejects.toThrow("Vercel project lookup");
				expect(calls).toEqual(["GET /v9/projects/hobo-ci"]);
				return;
			}
			await expect(upsert).resolves.toEqual({ projectId: "prj_created" });
			expect(calls).toEqual(["GET /v9/projects/hobo-ci", "POST /v9/projects"]);
		},
	);
});
