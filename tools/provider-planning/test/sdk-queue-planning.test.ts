import { bindle, collectBindleManifest } from "@hobo/bindles";
import { createAwsProvider } from "@hobo/cloud-aws";
import { createGcpProvider } from "@hobo/cloud-gcp";
import { createVercelProvider } from "@hobo/cloud-vercel";
import { targetFromBindleDefinition } from "@hobo/commands";
import { createRegistryFromProviders, plan } from "@hobo/control-plane";
import { describe, expect, it } from "vitest";

describe("SDK queue planning", () => {
	const app = bindle("queue-test", (b) => ({
		jobs: b.queue().allow("enqueue", "dequeue"),
	}));
	const manifest = collectBindleManifest(
		targetFromBindleDefinition(app),
	).manifest;
	it.each([
		["AWS", createAwsProvider(), "@hobo/cloud-aws"],
		["GCP", createGcpProvider(), "@hobo/cloud-gcp"],
		["Vercel", createVercelProvider(), "@hobo/cloud-vercel"],
	] as const)(
		"plans a queue using %s's queue definition",
		(_name, provider, providerId) => {
			const result = plan(
				manifest,
				{ deploymentId: "queue-test" },
				createRegistryFromProviders([provider]),
			);
			expect(result.ok).toBe(true);
			if (!result.ok) throw new Error(result.reason);
			expect(result.plan.resources[0]).toMatchObject({
				name: "jobs",
				port: "queue",
				provider: providerId,
			});
		},
	);
	it("does not treat a key-value or object-storage provider as a queue", () => {
		const provider = createVercelProvider();
		const storageOnly = {
			...provider,
			capabilities: provider.capabilities.filter(
				(capability) =>
					capability.port === "kv" || capability.port === "objectStore",
			),
		};
		expect(
			storageOnly.capabilities.map((capability) => capability.port),
		).toEqual(["objectStore", "kv"]);
		const result = plan(
			manifest,
			{ deploymentId: "queue-test" },
			createRegistryFromProviders([storageOnly]),
		);
		expect(result.ok).toBe(false);
	});
});
