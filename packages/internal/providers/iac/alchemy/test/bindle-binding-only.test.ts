/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion */
import { Resource } from "alchemy";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import { describe, expect, it } from "vitest";
import {
	describeAlchemyPrimitiveSupport,
	mapBindleToAlchemy,
} from "../src/index.js";

type Worker = Resource<"Spec.Worker", object, { id: string }, { kind: string }>;
const Worker = Resource<Worker>("Spec.Worker");
const logic = () => "ok";
const declaration = {
	name: "app",
	resources: {
		mail: {
			kind: "notify",
			name: "mail",
			stableId: "notify:mail",
			declaredAllow: ["send"],
			dependsOn: [],
			annotations: [],
		},
		web: {
			kind: "web",
			name: "web",
			stableId: "web:web",
			declaredAllow: [],
			dependsOn: ["notify"],
			annotations: [],
		},
	},
	edges: [{ from: "web", to: "mail" }],
	requirements: {},
	entrypoint: (name: string) => (name === "web" ? logic : undefined),
};
function setup(
	kind:
		| "normal"
		| "no-attach"
		| "wrong-owner"
		| "delete-foreign"
		| "wrong-id" = "normal",
) {
	const descriptor = Object.freeze({ kind: "Spec.Mail", name: "mail" });
	const stack = {
		name: "App",
		stage: "test",
		resources: {},
		bindings:
			kind === "delete-foreign"
				? { foreign: [{ sid: "keep", data: { kind: "existing" } }] }
				: {},
		actions: {},
	};
	const registry = {
		notify: {
			resourceTypes: [],
			bindingTypes: ["Spec.Mail"],
			operations: ["send"],
			annotations: [],
			bindsEntrypoint: false,
			build: () =>
				Effect.succeed({
					resources: [],
					boundDependencies: [],
					binding: {
						type: "Spec.Mail",
						bindingId: "mail",
						descriptor,
						attach: (owner: Worker) =>
							kind === "no-attach"
								? Effect.void
								: kind === "wrong-owner"
									? Effect.gen(function* () {
											const other = yield* Worker("other", {});
											yield* other.bind("mail", { kind: "mail" });
										})
									: kind === "delete-foreign"
										? Effect.gen(function* () {
												Reflect.deleteProperty(stack.bindings, "foreign");
												yield* owner.bind("mail", { kind: "mail" });
											})
										: owner.bind(kind === "wrong-id" ? "other" : "mail", {
												kind: "mail",
											}),
					},
				}),
		},
		web: {
			resourceTypes: ["Spec.Worker"],
			operations: [],
			annotations: [],
			bindsEntrypoint: true,
			build: (input: {
				entrypoint: typeof logic;
				bindingDependencies: Record<string, { descriptor: object }>;
			}) =>
				Effect.gen(function* () {
					expect(input.bindingDependencies.mail?.descriptor).toBe(descriptor);
					const primary = yield* Worker("web", {});
					return {
						primary,
						resources: [primary],
						boundDependencies: ["mail"],
						boundEntrypoint: input.entrypoint,
					};
				}),
		},
	};
	const execute = () =>
		Effect.runPromise(
			mapBindleToAlchemy<typeof logic, Record<string, never>, never>(
				declaration,
				registry as never,
				{
					assessRequirements: () => ({ status: "supported" }),
				},
			).pipe(Effect.provideService(StackContext, stack)),
		);
	return { stack, descriptor, execute, registry };
}

describe("Alchemy binding-only primitive mapping", () => {
	it("attaches the descriptor to its declared native owner", async () => {
		const f = setup();
		const result = await f.execute();
		expect(Object.keys(f.stack.resources)).toEqual(["web"]);
		expect(f.stack.bindings).toMatchObject({
			web: [{ sid: "mail", data: { kind: "mail" } }],
		});
		expect(result.bindings.mail?.descriptor).toBe(f.descriptor);
		expect(result.bindings.mail).not.toHaveProperty("attach");
	});
	it.each(["no-attach", "wrong-owner", "delete-foreign", "wrong-id"] as const)(
		"rejects a binding that did not attach exactly to its owner: %s",
		async (kind) => {
			await expect(setup(kind).execute()).rejects.toThrow("MAPPING_INCOMPLETE");
		},
	);
	it("rejects a binding mapper that registers an unreported resource through a captured stack", async () => {
		const f = setup();
		const notify = {
			...f.registry.notify,
			build: () =>
				Effect.gen(function* () {
					yield* Worker("unreported", {}).pipe(
						Effect.provideService(StackContext, f.stack),
					);
					return {
						resources: [],
						boundDependencies: [],
						binding: {
							type: "Spec.Mail",
							bindingId: "mail",
							descriptor: f.descriptor,
							attach: () => Effect.void,
						},
					};
				}),
		};
		const effect = mapBindleToAlchemy(
			declaration,
			{ ...f.registry, notify } as never,
			{ assessRequirements: () => ({ status: "supported" }) },
		);
		await expect(
			Effect.runPromise(
				effect.pipe(Effect.provideService(StackContext, f.stack)),
			),
		).rejects.toThrow("MAPPING_INCOMPLETE");
	});
	it("reports binding-only capability separately from native resources", () => {
		const { registry } = setup();
		const report = describeAlchemyPrimitiveSupport(
			[{ factory: "notify", allowVerbs: ["send"] }],
			registry as never,
		);
		expect(report[0]).toMatchObject({
			status: "supported",
			resourceTypes: [],
			bindingTypes: ["Spec.Mail"],
			supportedOperations: ["send"],
		});
	});
	it("rejects an unattached binding-only primitive", async () => {
		const f = setup();
		const alone = {
			...declaration,
			resources: { mail: declaration.resources.mail },
			edges: [],
			entrypoint: () => undefined,
		};
		const mapper = {
			resourceTypes: [],
			bindingTypes: ["Spec.Mail"],
			operations: ["send"],
			annotations: [],
			bindsEntrypoint: false,
			build: () =>
				Effect.succeed({
					resources: [],
					boundDependencies: [],
					binding: {
						type: "Spec.Mail",
						bindingId: "mail",
						descriptor: f.descriptor,
						attach: () => Effect.void,
					},
				}),
		};
		const effect = mapBindleToAlchemy<
			typeof logic,
			Record<string, never>,
			never
		>(alone, { notify: mapper } as never, {
			assessRequirements: () => ({ status: "supported" }),
		});
		await expect(
			Effect.runPromise(
				effect.pipe(Effect.provideService(StackContext, f.stack)),
			),
		).rejects.toThrow("MAPPING_INCOMPLETE");
	});
});
/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */
