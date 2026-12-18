import { yard } from "@hobo/yards/catalog";
import { registerProviderYard } from "@hobo/yards/provider-contract";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { LOCAL_HOST_PROVIDER_ID } from "../../src/local-host.js";

export function placementYard(
	id = "local",
	provider: string = LOCAL_HOST_PROVIDER_ID,
	componentHosts: readonly string[] = provider === LOCAL_HOST_PROVIDER_ID ||
	provider === "local"
		? ["local", "oci", "wasm"]
		: [],
) {
	return registerProviderYard(
		yard(id.replace(/^yard:/u, ""), { provider, componentHosts }),
		{
			mappings: {
				command: {
					build: () =>
						Effect.sync(() => {
							const runtime = { version: process.version };
							return {
								primary: runtime,
								resources: [runtime],
								boundDependencies: [],
							};
						}),
				},
			},
			providers: () => Layer.empty,
		},
	);
}
