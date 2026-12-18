import { camp } from "@hobo/camps";
import { registerProviderYard, type Yard } from "@hobo/yards";
import { yard } from "@hobo/yards/catalog";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";

export function makeYard(name: string, providerId: string): Yard {
	const dev = camp("dev", {
		envType: "development",
		require: ["managed-http-runtime"],
		runtimeRequirements: ["local"],
	});
	return registerProviderYard(
		yard(name, {
			provider: providerId,
			regions: ["local"],
			camps: [dev],
		}),
		{
			providers: () => Layer.empty,
			mappings: {
				link: {
					build: (region: string) =>
						Effect.sync(() => {
							const link = { region };
							return {
								primary: link,
								resources: [link],
								boundDependencies: [],
							};
						}),
				},
			},
		},
	);
}
