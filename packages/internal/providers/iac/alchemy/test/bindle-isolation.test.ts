import { Resource } from "alchemy";
import { Action } from "alchemy/Action";
import * as Namespace from "alchemy/Namespace";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import { mapBindleToAlchemy } from "../src/bindle.js";
import type { AlchemyPrimitiveInput } from "../src/bindle-contract.js";

type Spec = Resource<"Spec.Resource", { tag: string }, { id: string }>;
const Spec = Resource<Spec>("Spec.Resource");
const supportedRequirements = {
	assessRequirements: () => ({ status: "supported" as const }),
};
const stack = () => ({
	name: "App",
	stage: "test",
	resources: {},
	bindings: {},
	actions: {},
});
const definition = (name: string, resource: string) => ({
	name,
	resources: {
		[resource]: {
			kind: "spec",
			name: resource,
			stableId: `spec:${resource}`,
			declaredAllow: [],
			dependsOn: [],
			annotations: [],
		},
	},
	edges: [],
	requirements: {},
	entrypoint: () => undefined,
});
function mapper(tag: string) {
	return {
		spec: {
			resourceTypes: ["Spec.Resource"],
			operations: [],
			annotations: [],
			bindsEntrypoint: false,
			build: (input: AlchemyPrimitiveInput<unknown, unknown>) =>
				Effect.gen(function* () {
					const primary = yield* Spec(input.declaration.name, { tag });
					return { primary, resources: [primary], boundDependencies: [] };
				}),
		},
	};
}
function execute<A, E, R>(effect: Effect.Effect<A, E, R>, target = stack()) {
	// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- SAFETY: these tests supply the Alchemy stack service needed by their real resource constructors.
	return Effect.runPromise(
		effect.pipe(Effect.provideService(StackContext, target)) as Effect.Effect<
			A,
			E,
			never
		>,
	);
}

describe("Alchemy Bindle identity ownership", () => {
	it.each(["sequential", "concurrent"] as const)(
		"rejects %s mappings that would alias an existing resource",
		async (mode) => {
			const first = mapBindleToAlchemy(
				definition("first", "cache"),
				mapper("first"),
				supportedRequirements,
			);
			const second = mapBindleToAlchemy(
				definition("second", "cache"),
				mapper("second"),
				supportedRequirements,
			);
			const program =
				mode === "sequential"
					? Effect.gen(function* () {
							yield* first;
							yield* second;
						})
					: Effect.all([first, second], { concurrency: "unbounded" });
			await expect(execute(program)).rejects.toThrow(
				"BINDLE_IDENTITY_COLLISION",
			);
		},
	);

	it("rejects a raw resource registered before the Bindle", async () => {
		const program = Effect.gen(function* () {
			yield* Spec("cache", { tag: "raw" });
			yield* mapBindleToAlchemy(
				definition("app", "cache"),
				mapper("bindle"),
				supportedRequirements,
			);
		});
		await expect(execute(program)).rejects.toThrow("BINDLE_IDENTITY_COLLISION");
	});

	it("rejects resources registered through a captured stack outside the mapped inventory", async () => {
		const target = stack();
		const mapping = mapper("mapped");
		const build = mapping.spec.build;
		mapping.spec.build = (input) =>
			Effect.gen(function* () {
				yield* Spec("hidden-host", { tag: "unreported" }).pipe(
					Effect.provideService(StackContext, target),
				);
				return yield* build(input);
			});
		await expect(
			execute(
				mapBindleToAlchemy(
					definition("app", "cache"),
					mapping,
					supportedRequirements,
				),
				target,
			),
		).rejects.toThrow("MAPPING_INCOMPLETE");
	});

	it("rejects actions registered through a captured stack", async () => {
		const target = stack();
		const Build = Action("Spec.Build", () => Effect.succeed({ ok: true }));
		const mapping = mapper("mapped");
		const build = mapping.spec.build;
		mapping.spec.build = (input) =>
			Effect.gen(function* () {
				yield* Build("hidden-build", {}).pipe(
					Effect.provideService(StackContext, target),
				);
				return yield* build(input);
			});
		await expect(
			execute(
				mapBindleToAlchemy(
					definition("app", "cache"),
					mapping,
					supportedRequirements,
				),
				target,
			),
		).rejects.toThrow("MAPPING_INCOMPLETE");
	});

	it("rejects replacement of an existing resource through a captured stack", async () => {
		const target = stack();
		await execute(
			Spec("existing", { tag: "original" }).pipe(Effect.asVoid),
			target,
		);
		const mapping = mapper("mapped");
		const build = mapping.spec.build;
		mapping.spec.build = (input) =>
			Effect.gen(function* () {
				Object.defineProperty(target.resources, "existing", {
					value: {},
					enumerable: true,
					configurable: true,
					writable: true,
				});
				return yield* build(input);
			});
		await expect(
			execute(
				mapBindleToAlchemy(
					definition("app", "cache"),
					mapping,
					supportedRequirements,
				),
				target,
			),
		).rejects.toThrow("MAPPING_INCOMPLETE");
	});

	it("rejects bindings attached to a resource outside the mapped inventory", async () => {
		const target = stack();
		const mapping = mapper("mapped");
		const build = mapping.spec.build;
		mapping.spec.build = (input) =>
			Effect.gen(function* () {
				Object.defineProperty(target.bindings, "foreign", {
					value: [{ sid: "unexpected", data: {} }],
					enumerable: true,
					configurable: true,
					writable: true,
				});
				return yield* build(input);
			});
		await expect(
			execute(
				mapBindleToAlchemy(
					definition("app", "cache"),
					mapping,
					supportedRequirements,
				),
				target,
			),
		).rejects.toThrow("MAPPING_INCOMPLETE");
	});

	it("rejects replacement of an existing binding", async () => {
		const target = stack();
		const existing = [{ sid: "existing", data: {} }];
		Object.defineProperty(target.bindings, "foreign", {
			value: existing,
			enumerable: true,
			configurable: true,
			writable: true,
		});
		const mapping = mapper("mapped");
		const build = mapping.spec.build;
		mapping.spec.build = (input) =>
			Effect.gen(function* () {
				existing[0] = { sid: "replaced", data: {} };
				return yield* build(input);
			});
		await expect(
			execute(
				mapBindleToAlchemy(
					definition("app", "cache"),
					mapping,
					supportedRequirements,
				),
				target,
			),
		).rejects.toThrow("MAPPING_INCOMPLETE");
	});

	it("permits distinct Alchemy namespaces without renaming existing declarations", async () => {
		const one = mapBindleToAlchemy(
			definition("first", "cache"),
			mapper("one"),
			supportedRequirements,
		);
		const two = mapBindleToAlchemy(
			definition("second", "cache"),
			mapper("two"),
			supportedRequirements,
		);
		const result = await execute(
			Effect.all([Namespace.push("one", one), Namespace.push("two", two)]),
		);
		expect(result.map((item) => item.primary.cache?.FQN)).toEqual([
			"one/cache",
			"two/cache",
		]);
	});

	it("rejects reused action identities, including across primitives within one Bindle", async () => {
		const Build = Action("Spec.Build", () => Effect.succeed({ ok: true }));
		const mapping = {
			spec: {
				resourceTypes: ["Spec.Resource"],
				operations: [],
				annotations: [],
				bindsEntrypoint: false,
				build: (input: AlchemyPrimitiveInput<unknown, unknown>) =>
					Effect.gen(function* () {
						yield* Build("shared-build", {});
						const primary = yield* Spec(input.declaration.name, {
							tag: input.declaration.name,
						});
						return { primary, resources: [primary], boundDependencies: [] };
					}),
			},
		};
		const first = definition("app", "one");
		const second = definition("app", "two");
		const app = {
			...first,
			resources: { ...first.resources, ...second.resources },
		};
		await expect(
			execute(mapBindleToAlchemy(app, mapping, supportedRequirements)),
		).rejects.toThrow("BINDLE_IDENTITY_COLLISION");
	});

	it("documents why the host must forbid later raw reuse of a mapped identity", async () => {
		const program = Effect.gen(function* () {
			const mapped = yield* mapBindleToAlchemy(
				definition("app", "cache"),
				mapper("first"),
				supportedRequirements,
			);
			const raw = yield* Spec("cache", { tag: "second" });
			return { original: mapped.primary.cache, raw };
		});
		const result = await execute(program);
		expect(result.raw).toBe(result.original);
	});
});
