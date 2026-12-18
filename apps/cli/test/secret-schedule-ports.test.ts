import { createCloudflareProvider } from "@hobo/cloud-cloudflare";
import { compileProjectManifest } from "@hobo/commands";
import { createRegistryFromProviders, plan } from "@hobo/control-plane";
import { describe, expect, it } from "vitest";

import { installableProvidersFor } from "../src/add-command.js";
import "../src/cli.js";
import { toRegistrableProvider } from "../src/compose.js";
import { createSecretStoreProvider } from "../src/secret-store-providers.js";

const CI_PROJECT = new URL("../../ci/", import.meta.url).pathname;

describe("the secretRef and schedule ports", () => {
	it("every secret store is installable for secretRef", () => {
		expect(installableProvidersFor("secretRef")).toEqual([
			"1password",
			"bitwarden",
			"infisical",
		]);
	});

	it("a secret store realizes references only, for access and put", () => {
		const store = createSecretStoreProvider("bitwarden");
		const port = store.capabilities[0];
		expect(
			port?.satisfies({ port: "secretRef", features: ["access", "put"] }),
		).toEqual({ kind: "full" });
		expect(
			port?.satisfies({ port: "secretRef", features: ["rotate"] }),
		).toEqual({
			kind: "partial",
			missing: ["rotate"],
		});
		const manifest = JSON.stringify(store.capabilityManifest());
		expect(manifest).toContain('"realizes":"reference"');
	});

	it("places every CI relay resource on Cloudflare and the secret store, with no cloud account", async () => {
		const manifest = await compileProjectManifest(CI_PROJECT);
		if (manifest === null) throw new Error("the CI project has no manifest");
		const registry = createRegistryFromProviders([
			toRegistrableProvider(createCloudflareProvider()),
			createSecretStoreProvider("bitwarden"),
		]);
		const result = plan(manifest, { deploymentId: "ci" }, registry);
		const unmet = result.ok
			? []
			: result.remediations.map((r) => `${r.resource}:${r.requiredPort}`);
		// Everything places: Workers, KV, Queues and Cron Triggers on Cloudflare,
		// the config on the secret store.
		expect(unmet).toEqual([]);
	});
});
