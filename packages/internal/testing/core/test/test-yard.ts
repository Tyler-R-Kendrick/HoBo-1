import { registerProviderYard } from "@hobo/yards";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export const testYard = registerProviderYard({
	name: "test-yard",
	mappings: {
		service: {
			build(name: string) {
				return Effect.sync(() => {
					const primary = { name };
					return { primary, resources: [primary], boundDependencies: [] };
				});
			},
		},
	},
	providers: () => Layer.empty,
});
