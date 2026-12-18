import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect, it } from "vitest";
import {
	defineStation,
	isProviderYard,
	registerProviderYard,
} from "../src/index.js";
import { yard } from "../src/inventory.js";
import { withEndpoint } from "./provider-fixture.js";

const catalog = yard("team", { provider: "team" });

it("runs the registered endpoint mapping and carries its layer through Station by identity", () => {
	const configured = withEndpoint(catalog);
	const [registered] = defineStation("station", { yards: [configured] }).yards;
	expect(registered).toBe(configured);
	expect(registered?.mappings.api).toBe(configured.mappings.api);
	const result = Effect.runSync(
		configured.mappings.api
			.build("https://team.example/status")
			.pipe(Effect.provide(configured.providers())),
	);
	expect(result.primary.href).toBe("https://team.example/status");
	expect(result.resources[0]).toBe(result.primary);
	expect(Layer.isLayer(configured.providers())).toBe(true);
	expect(isProviderYard(catalog)).toBe(false);
	expect(isProviderYard(JSON.parse(JSON.stringify(configured)))).toBe(false);
});

it("requires an Effect Layer from the provider factory", () => {
	const configured = registerProviderYard(catalog, {
		mappings: withEndpoint(catalog).mappings,
		// @ts-expect-error
		providers: () => 42,
	});
	expect(() => configured.providers()).toThrow(/Effect Layer/u);
});

it("rejects an empty mapping table", () => {
	expect(() =>
		registerProviderYard(catalog, {
			mappings: {},
			providers: () => Layer.empty,
		}),
	).toThrow(/executable implementation/u);
});

it("registers a binding-only primitive without inventing a resource", () => {
	const binding = Object.freeze({ name: "mail" });
	const configured = registerProviderYard(catalog, {
		mappings: {
			notify: {
				build: () =>
					Effect.succeed({
						binding,
						resources: [] as const,
						boundDependencies: [],
					}),
			},
		},
		providers: () => Layer.empty,
	});
	const result = Effect.runSync(configured.mappings.notify.build());
	expect(result.binding).toBe(binding);
	expect(result.resources).toEqual([]);
	expect(result).not.toHaveProperty("primary");
});

export function invalidPrimitiveMappings() {
	registerProviderYard(catalog, {
		// @ts-expect-error
		mappings: { api: { build: () => "inert" } },
		providers: () => Layer.empty,
	});
	registerProviderYard(catalog, {
		// @ts-expect-error
		mappings: { api: { build: () => Promise.resolve("inert") } },
		providers: () => Layer.empty,
	});
	registerProviderYard(catalog, {
		// @ts-expect-error
		mappings: { api: { build: () => Effect.succeed("inert") } },
		providers: () => Layer.empty,
	});
	// @ts-expect-error
	defineStation("station", { yards: [catalog] });
}
