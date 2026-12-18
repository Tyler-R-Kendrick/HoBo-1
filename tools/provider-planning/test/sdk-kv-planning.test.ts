import { bindle, collectBindleManifest } from "@hobo/bindles";
import { createAwsProvider } from "@hobo/cloud-aws";
import { createCloudflareProvider } from "@hobo/cloud-cloudflare";
import { createGcpProvider } from "@hobo/cloud-gcp";
import { targetFromBindleDefinition } from "@hobo/commands";
import { createRegistryFromProviders, plan } from "@hobo/control-plane";
import { describe, expect, it } from "vitest";
import { contract } from "../src/contract.js";

describe("SDK key-value planning", () => {
	it.each([
		["AWS", createAwsProvider(), "@hobo/cloud-aws"],
		["Cloudflare", createCloudflareProvider(), "@hobo/cloud-cloudflare"],
		["GCP", createGcpProvider(), "@hobo/cloud-gcp"],
	] as const)(
		"plans an unconstrained key-value declaration using %s",
		(_name, provider, providerId) => {
			const app = bindle(contract.request.deploymentId, (b) => ({
				cache: b.kv().allow("get", "set"),
			}));
			const manifest = collectBindleManifest(
				targetFromBindleDefinition(app),
			).manifest;
			const result = plan(
				manifest,
				contract.request,
				createRegistryFromProviders([provider]),
			);
			expect(result.ok).toBe(true);
			if (!result.ok) throw new Error(result.reason);
			expect(result.plan.resources[0]).toMatchObject({
				...contract.response.body,
				provider: providerId,
			});
		},
	);
});
