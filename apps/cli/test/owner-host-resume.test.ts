import { mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { PassThrough } from "node:stream";
import {
	loadOwnerSignInCache,
	scopeForOwnerProject,
	secretStoreLocatorPath,
} from "@hobo/ci";
import { createMemorySecretsPort } from "@hobo/identity-core";
import { fileSettingsStore } from "@hobo/ui-connect";
import { createTrustedVault } from "@hobo-labs/core";
import { expect, it, vi } from "vitest";
import { saveDeviceStore } from "../src/owner-device-store.js";
import { composeHoboMcp } from "../src/owner-host.js";
import { supportsOwnerGuard } from "./support/owner-guard-support.js";

it.skipIf(!supportsOwnerGuard())(
	"resumes only matching paired Bitwarden access without changing the regular sign-in cache",
	async () => {
		const cwd = await realpath(
			await mkdtemp(join(tmpdir(), "relay-owner-resume-")),
		);
		vi.stubEnv("XDG_STATE_HOME", cwd);
		vi.stubEnv("XDG_CONFIG_HOME", cwd);
		const vault = createTrustedVault();
		const port = createMemorySecretsPort({ id: "fixture" });
		const settings = { HOBO_SECRET_STORE: "bitwarden", BWS_SERVER: "us" };
		let opens = 0;
		const create = (remote = true) =>
			composeHoboMcp({
				projectDir: cwd,
				output: new PassThrough(),
				remote,
				bitwardenRelay: {
					kind: "bitwarden-oidc",
					endpoint: "https://owner.example.com",
					vercelTeamId: "team_123",
					vercelTeamSlug: "acme",
					vercelProjectId: "prj_X",
					vercelProjectName: "my-app",
					environment: "production",
				},
				ownerSignIn: async ({ vault: scoped }) => {
					opens++;
					if (scoped.reveal("BWS_ACCESS_TOKEN") !== "synthetic-owner-access")
						throw Error("Missing paired access");
					return {
						kind: "owner",
						owner: {
							id: "bitwarden",
							chosen: true,
							missing: [],
							handOffSignIn: undefined,
							opened: {
								id: "bitwarden",
								port,
								reference: (name) => `owner://${name}`,
							},
							infisicalFolder: undefined,
							unopened: undefined,
							stage: async () => {
								throw Error();
							},
						},
					};
				},
			});
		const resume = async (remote = true) => {
			const host = create(remote);
			try {
				const active = await host.resumePairedStore();
				if (active) expect(await host.resumePairedStore()).toBe(true);
				expect(host.sessions.status(cwd, "cd").established).toBe(false);
				return active;
			} finally {
				await host.close();
			}
		};
		try {
			expect(await resume()).toBe(false);
			vault.put("OP_SERVICE_ACCOUNT_TOKEN", "synthetic-other-store");
			saveDeviceStore(
				cwd,
				{
					HOBO_SECRET_STORE: "1password",
					OP_VAULT_ID: "fixture",
					OP_SERVICE_ACCOUNT_EXPIRES_AT: new Date(
						Date.now() + 60000,
					).toISOString(),
				},
				vault,
			);
			expect(await resume()).toBe(false);
			vault.drop("OP_SERVICE_ACCOUNT_TOKEN");
			vault.put("BWS_ACCESS_TOKEN", "synthetic-owner-access");
			saveDeviceStore(cwd, settings, vault);
			await expect(resume(false)).rejects.toMatchObject({
				code: "HOBO_OWNER_SCOPE_REFUSED",
			});
			const locator = fileSettingsStore(secretStoreLocatorPath(cwd));
			await locator.write({ ...settings, BWS_SERVER: "eu" });
			expect(await resume()).toBe(false);
			expect(opens).toBe(0);
			await locator.write(settings);
			expect(await resume()).toBe(true);
			expect(await resume()).toBe(true);
			expect(opens).toBe(2);
			expect(
				loadOwnerSignInCache(scopeForOwnerProject("ci", cwd)),
			).toBeUndefined();
		} finally {
			vault.clear();
			vi.unstubAllEnvs();
			await rm(cwd, { recursive: true, force: true });
		}
	},
);
