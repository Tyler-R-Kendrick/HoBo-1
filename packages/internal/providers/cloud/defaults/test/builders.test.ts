import { defineStation, isProviderYard } from "@hobo/yards";
import { describe, expect, it } from "vitest";
import {
	aws,
	azure,
	camp,
	cloudflare,
	gcp,
	station,
	vercel,
} from "../src/index.js";

describe("provider catalog metadata", () => {
	it.each([aws, azure, cloudflare, gcp, vercel])(
		"exposes inventory independently of SDK mappings",
		(provider) => {
			const catalog = provider.Catalog();
			expect(catalog.providerId).toBe(provider.PROVIDER_ID);
			expect(isProviderYard(catalog)).toBe(false);
		},
	);
});

it("registers the imported configured Yard through either Station entry point", () => {
	const edge = cloudflare.Yard({ primitives: { workerModules: {} } });
	const built = station("team", (s) => {
		s.yard(edge);
	});
	expect(built).toEqual(defineStation("team", { yards: [edge] }));
	expect(built.yards[0]).toBe(edge);
});

it("builds an unattached Camp", () => {
	const preview = camp("preview", (c) => c.preview().require("ephemeral"));
	expect(preview.id).toBe("preview");
	expect(preview.envType).toBe("ephemeral");
	expect(preview.derivedProviderId).toBeUndefined();
});
