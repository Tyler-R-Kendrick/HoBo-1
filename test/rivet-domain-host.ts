import { Providers } from "@alchemy.run/rivet";
import { NodeHost, PoolHost } from "@alchemy.run/rivet/Host";
import * as Provider from "alchemy/Provider";
import { Stack } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { vi } from "vitest";

export async function hostedObjectNames<R>(
	build: (pool: Layer.Layer<PoolHost>) => Layer.Layer<R, never, Providers>,
) {
	const names: string[] = [];
	const unexpected = () =>
		Effect.die(new Error("a running node must not redeploy its pool"));
	const layer = build(
		Layer.succeed(PoolHost, {
			deployCrate: unexpected,
			deployDockerfile: unexpected,
			deployExternal: unexpected,
		}),
	);
	vi.stubGlobal("__ALCHEMY_RUNTIME__", true);
	try {
		await Effect.runPromise(
			Layer.build(layer).pipe(
				Effect.provideService(Stack, {
					name: "Test",
					stage: "test",
					resources: {},
					bindings: {},
					actions: {},
				}),
				Effect.provideService(NodeHost, {
					entrypoint: layer,
					host: ({ name }) =>
						Effect.sync(() => {
							names.push(name);
						}),
				}),
				Effect.provide(Layer.effect(Providers, Provider.collection([]))),
				Effect.scoped,
			),
		);
		return names;
	} finally {
		vi.unstubAllGlobals();
	}
}
