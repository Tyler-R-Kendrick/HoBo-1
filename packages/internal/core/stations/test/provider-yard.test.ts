import { isProviderYard as registeredByWorkspace } from "@hobo/yards/provider-contract";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect, it } from "vitest";
import {
	defineStation,
	isProviderYard,
	registerProviderYard,
	yardToContract,
} from "../src/yard.js";

it("preserves a third-party provider's mappings through the public authoring entry point", () => {
	const mappings = {
		service: {
			build: (endpoint: string) =>
				Effect.sync(() => {
					const primary = new URL(endpoint);
					return { primary, resources: [primary], boundDependencies: [] };
				}),
		},
	};
	const provider = registerProviderYard({
		name: "Team host",
		mappings,
		providers: () => Layer.empty,
	});
	const [registered] = defineStation("team", { yards: [provider] }).yards;
	expect(registered).toBe(provider);
	expect(registered?.mappings.service).toBe(mappings.service);
	expect(isProviderYard(provider)).toBe(true);
	expect(registeredByWorkspace(provider)).toBe(true);
	expect(isProviderYard(yardToContract(provider))).toBe(false);
});
