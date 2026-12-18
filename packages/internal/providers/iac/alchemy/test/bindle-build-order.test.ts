import { Resource } from "alchemy";
import * as Provider from "alchemy/Provider";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import { expect, it } from "vitest";
import { mapBindleToAlchemy } from "../src/bindle.js";
import type {
	AlchemyPrimitiveGraph,
	AlchemyPrimitiveMapper,
} from "../src/bindle-contract.js";

type Thing = Resource<"Spec.Thing", object, { id: string }>;
const Thing = Resource<Thing>("Spec.Thing");
const resource = (name: string) => ({
	kind: "thing",
	name,
	stableId: `thing:${name}`,
	declaredAllow: [],
	dependsOn: [],
	annotations: [],
});
const definition = {
	name: "test",
	resources: { alpha: resource("alpha"), zulu: resource("zulu") },
	edges: [],
	requirements: {},
	entrypoint: () => undefined,
};
const requirements = {
	assessRequirements: () => ({ status: "supported" as const }),
};
const stack = () => ({
	name: "Test",
	stage: "test",
	resources: {},
	bindings: {},
	actions: {},
});
const provider = Provider.succeed(Thing, {
	reconcile: () => Effect.succeed({ id: "id" }),
	delete: () => Effect.void,
});

it("builds prerequisites first without changing declared dependency bindings", async () => {
	const calls: string[] = [];
	const mapper: AlchemyPrimitiveMapper<
		never,
		object,
		Provider.Provider<Thing>
	> = {
		resourceTypes: ["Spec.Thing"],
		operations: [],
		annotations: [],
		bindsEntrypoint: false,
		buildAfter: (_graph, declaration) =>
			declaration.name === "alpha" ? ["zulu"] : [],
		build: (input) =>
			Effect.gen(function* () {
				calls.push(input.declaration.name);
				if (input.declaration.name === "alpha")
					expect(input.priorPrimitives?.zulu?.FQN).toBe("zulu");
				if (input.declaration.name === "alpha") {
					expect(input.priorDeclarations?.zulu).toEqual(resource("zulu"));
					expect(Object.isFrozen(input.priorDeclarations)).toBe(true);
					expect(input.graph?.nodes.zulu?.declaration).toEqual(
						resource("zulu"),
					);
					expect(Object.isFrozen(input.graph?.nodes)).toBe(true);
				}
				expect(input.dependencies).toEqual({});
				const primary = yield* Thing(input.declaration.name, {});
				return { primary, resources: [primary], boundDependencies: [] };
			}),
	};
	await Effect.runPromise(
		mapBindleToAlchemy(definition, { thing: mapper }, requirements).pipe(
			Effect.provideService(StackContext, stack()),
			Effect.provide(provider),
		),
	);
	expect(calls).toEqual(["zulu", "alpha"]);
});

it.each(["unknown", "self", "cycle", "duplicate", "async"] as const)(
	"rejects %s build precedence before building resources",
	async (mode) => {
		let built = 0;
		const mapper = {
			resourceTypes: ["Spec.Thing"],
			operations: [],
			annotations: [],
			bindsEntrypoint: false,
			buildAfter: (
				_graph: AlchemyPrimitiveGraph<object>,
				declaration: { name: string },
			) => {
				if (mode === "async") return Promise.reject(new Error("unavailable"));
				if (mode === "unknown") return ["missing"];
				if (mode === "self") return [declaration.name];
				if (mode === "duplicate")
					return declaration.name === "alpha" ? ["zulu", "zulu"] : [];
				return [declaration.name === "alpha" ? "zulu" : "alpha"];
			},
			build: () => {
				built++;
				return Effect.die("must not build");
			},
		};
		// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion, anti-slop/no-chained-type-assertions
		const untrusted = mapper as unknown as AlchemyPrimitiveMapper<
			undefined,
			object,
			never
		>;
		expect(() =>
			mapBindleToAlchemy(definition, { thing: untrusted }, requirements),
		).toThrow("BINDLE_GRAPH_UNSUPPORTED");
		await Promise.resolve();
		expect(built).toBe(0);
	},
);

it("reports a failed precedence authority before building resources", () => {
	let built = false;
	const mapper = {
		resourceTypes: ["Spec.Thing"],
		operations: [],
		annotations: [],
		bindsEntrypoint: false,
		buildAfter: () => {
			throw new Error("offline");
		},
		build: () => {
			built = true;
			return Effect.die("must not build");
		},
	};
	expect(() =>
		mapBindleToAlchemy(definition, { thing: mapper }, requirements),
	).toThrow("BINDLE_VALIDATION_UNAVAILABLE");
	expect(built).toBe(false);
});

it("rejects accessor-backed build precedence without invoking it", () => {
	let invoked = false;
	const mapper = {
		resourceTypes: ["Spec.Thing"],
		operations: [],
		annotations: [],
		bindsEntrypoint: false,
		get buildAfter() {
			invoked = true;
			return () => [];
		},
		build: () => Effect.die("must not build"),
	};
	expect(() =>
		mapBindleToAlchemy(definition, { thing: mapper }, requirements),
	).toThrow("BINDLE_VALIDATION_UNAVAILABLE");
	expect(invoked).toBe(false);
});
