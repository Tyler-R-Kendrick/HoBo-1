import * as Context from "effect/Context";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { registerProviderYard } from "../src/index.js";
import type { Yard } from "../src/inventory.js";

class EndpointHost extends Context.Service<
	EndpointHost,
	{ open(endpoint: string): URL }
>()("Test/EndpointHost") {}

export function withEndpoint(catalog: Yard) {
	return registerProviderYard(catalog, {
		providers: () =>
			Layer.succeed(EndpointHost, { open: (endpoint) => new URL(endpoint) }),
		mappings: {
			api: {
				build: (endpoint: string) =>
					Effect.map(EndpointHost, (host) => {
						const primary = host.open(endpoint);
						return { primary, resources: [primary], boundDependencies: [] };
					}),
			},
		},
	});
}
