import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { configureYard } from "../src/yard.js";
import { mappings } from "./fixtures/provider-yard.js";
export function invalidSdkMappings() {
	configureYard({
		name: "missing-resource-provider",
		mappings,
		// @ts-expect-error
		providers: () => Layer.empty,
	});
	const primary = new URL("https://team.example");
	const build = () =>
		Effect.succeed({ primary, resources: [primary], boundDependencies: [] });
	configureYard({
		name: "ordinary-object",
		// @ts-expect-error
		mappings: { service: { build } },
		providers: () => Layer.empty,
	});
}
