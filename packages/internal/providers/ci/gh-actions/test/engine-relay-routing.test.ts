import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { toJsonString } from "@bufbuild/protobuf";
import { DesiredCiPolicySchema, defineCiPolicy } from "@hobo/ci-core";
import { describe, expect, it } from "vitest";
import {
	inventoryCiEnginesFromRepository,
	normalizeCiEngineSelection,
} from "../src/ci-engine-inventory.js";
import {
	collectAllowedRelayOrigins,
	resolveEngineRelayOrigin,
	resolveEnvironmentEngines,
} from "../src/engine-relay-routing.js";
import { defineCiProjectConfig } from "../src/project-config.js";
import { githubCiProviders } from "../src/provider-contracts.js";
import {
	type CiWebhookRoutingContext,
	parseCiProjectSelection,
	relayWebhookPath,
	resolveCiRelayRoute,
} from "../src/relay-routing.js";

const basePolicy = () =>
	JSON.parse(
		toJsonString(
			DesiredCiPolicySchema,
			defineCiPolicy(
				{
					accountId: "ci",
					tenantId: "ci",
					pool: { label: "hobo", os: "linux", architecture: "x64" },
					providers: [
						{
							id: "gh",
							kind: "github",
							connectionRef: "gh",
							runsOn: "ubuntu-24.04",
						},
					],
					budget: {
						scope: "ci-account",
						currency: "USD",
						period: "manual",
						timeZone: "UTC",
						limitMicros: 1_000_000,
					},
					routing: {
						strategy: "min-cost",
						noEligibleProvider: "queue",
						unknownAllocation: "zero",
					},
					thresholds: [],
				},
				githubCiProviders,
			),
		),
	);

describe("engine-aware CI routing", () => {
	it("routes webhooks under /engines/<engine>/ci/github/webhooks", () => {
		expect(relayWebhookPath("gh-actions")).toBe(
			"/ci/engines/gh-actions/github/webhooks",
		);
	});

	it("resolves per-engine relay overrides", () => {
		const config = defineCiProjectConfig({
			defaultEnvironment: "dev",
			environments: {
				dev: {
					relayOrigin: "https://relay.example.com",
					engineRelays: {
						vercel: { relayOrigin: "https://vercel-relay.example.com" },
					},
					policy: basePolicy(),
				},
			},
		});
		const env = config.environments.dev;
		if (!env) throw new Error("dev environment");
		expect(resolveEngineRelayOrigin(env, "gh-actions")).toBe(
			"https://relay.example.com",
		);
		expect(resolveEngineRelayOrigin(env, "vercel")).toBe(
			"https://vercel-relay.example.com",
		);
		expect([...collectAllowedRelayOrigins(env)].sort()).toEqual(
			["https://relay.example.com", "https://vercel-relay.example.com"].sort(),
		);
	});

	it("filters served engines with --engine selection", () => {
		const inventory = ["gh-actions", "vercel", "dagger"] as const;
		expect(
			normalizeCiEngineSelection({
				inventory,
				cli: ["gh-actions"],
			}),
		).toEqual(["gh-actions"]);
		expect(() =>
			normalizeCiEngineSelection({
				inventory,
				cli: ["cf"],
			}),
		).toThrow(/unavailable CI engine/);
	});

	it("includes repo ci-* packages in inventory", async () => {
		const repoRoot = fileURLToPath(
			new URL("../../../../../..", import.meta.url),
		);
		const engines = await inventoryCiEnginesFromRepository(repoRoot);
		expect(engines).toContain("gh-actions");
		expect(engines).toContain("vercel");
		expect(engines.length).toBeGreaterThan(1);
	});

	it("inventories the relay app as the vercel engine", async () => {
		const root = mkdtempSync(join(tmpdir(), "hobo-engine-inventory-"));
		try {
			expect(await inventoryCiEnginesFromRepository(root)).toEqual([
				"gh-actions",
			]);
			mkdirSync(join(root, "apps", "relay"), { recursive: true });
			expect(await inventoryCiEnginesFromRepository(root)).toEqual(["vercel"]);
		} finally {
			rmSync(root, { recursive: true, force: true });
		}
	});

	it("resolveCiRelayRoute carries engine id and override origin", () => {
		const config = defineCiProjectConfig({
			defaultEnvironment: "dev",
			environments: {
				dev: {
					relayOrigin: "https://relay.example.com",
					engineRelays: {
						"gh-actions": { relayOrigin: "http://127.0.0.1:8787" },
					},
					allowInsecureLoopback: true,
					policy: basePolicy(),
				},
			},
		});
		const context: CiWebhookRoutingContext = {
			repositoryFullName: "org/repo",
			repositoryId: 1,
			installationId: 1,
			workflowRunId: 1,
			eventName: "push",
			headBranch: "main",
			headRef: "refs/heads/main",
			isForkPullRequest: false,
			configRef: "a".repeat(40),
		};
		const route = resolveCiRelayRoute({
			config,
			selection: parseCiProjectSelection({}),
			context,
			engine: "gh-actions",
		});
		expect(route.engine).toBe("gh-actions");
		expect(route.relayOrigin).toBe("http://127.0.0.1:8787");
	});

	it("resolveEnvironmentEngines prefers CLI over profile list", () => {
		const config = defineCiProjectConfig({
			defaultEnvironment: "dev",
			environments: {
				dev: {
					relayOrigin: "https://relay.example.com",
					engines: ["gh-actions", "vercel"],
					policy: basePolicy(),
				},
			},
		});
		const env = config.environments.dev;
		if (!env) throw new Error("dev environment");
		expect(
			resolveEnvironmentEngines({
				environment: env,
				inventory: ["gh-actions", "vercel", "dagger"],
				cliEngines: ["gh-actions"],
			}),
		).toEqual(["gh-actions"]);
	});
});
