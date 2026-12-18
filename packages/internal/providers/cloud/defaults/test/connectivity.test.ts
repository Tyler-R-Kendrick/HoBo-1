import { createConnectivityRegistry } from "@hobo/manifest-bindings";
import { describe, expect, it } from "vitest";
import { STANDARD_CONNECTIVITY } from "../src/standard-connectivity.js";

describe("connectivity resolution", () => {
	const registry = createConnectivityRegistry(STANDARD_CONNECTIVITY);

	it("resolves Hyperdrive for a Worker consuming a postgres binding", () => {
		const resolved = registry.resolve({
			bindingProfileRef: "binding.postgresql/v1",
			runtimeModel: "serverless_faas",
			providerId: "cloudflare",
		});
		expect(resolved.map((entry) => entry.id)).toEqual([
			"cloudflare.postgres.hyperdrive/v1",
			"cloudflare.postgres.neon-serverless/v1",
		]);
	});

	it("treats Hyperdrive as connectivity, not as a database", () => {
		const hyperdrive = STANDARD_CONNECTIVITY.find(
			(entry) => entry.id === "cloudflare.postgres.hyperdrive/v1",
		);
		expect(hyperdrive?.projection).toBe("provider-binding");
		expect(hyperdrive?.consumesBindingProfiles).toEqual([
			"binding.postgresql/v1",
		]);
	});

	it("does not offer a Cloudflare projection inside a Vercel yard", () => {
		const resolved = registry.resolve({
			bindingProfileRef: "binding.postgresql/v1",
			runtimeModel: "serverless_faas",
			providerId: "vercel",
		});
		expect(resolved.map((entry) => entry.id)).toEqual([
			"vercel.postgres.environment-ref/v1",
		]);
	});

	it("falls back to service-binding files for an OCI workload", () => {
		const resolved = registry.resolve({
			bindingProfileRef: "binding.postgresql/v1",
			runtimeModel: "oci",
		});
		expect(resolved.map((entry) => entry.id)).toEqual([
			"oci.service-binding-files/v1",
		]);
	});

	it("returns nothing when no projection exists for the runtime", () => {
		expect(
			registry.resolve({
				bindingProfileRef: "binding.s3/v1",
				runtimeModel: "vm_iaas",
			}),
		).toEqual([]);
	});

	it("orders results deterministically regardless of registration order", () => {
		const reversed = createConnectivityRegistry(
			[...STANDARD_CONNECTIVITY].reverse(),
		);
		expect(reversed.list().map((e) => e.id)).toEqual(
			registry.list().map((e) => e.id),
		);
	});

	it("rejects duplicate implementation ids", () => {
		const first = STANDARD_CONNECTIVITY[0];
		if (!first) throw new Error("missing connectivity fixture");
		expect(() => createConnectivityRegistry([first, first])).toThrow(
			/duplicate connectivity implementation/u,
		);
	});
});
