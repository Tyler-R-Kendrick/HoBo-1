import { readFileSync } from "node:fs";
import * as Provider from "alchemy/Provider";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { CATALOG_ROWS } from "../../../../core/bindles/src/types.js";
import { mapBindleToAlchemy } from "../src/bindle.js";
import { describeAlchemyPrimitiveSupport } from "../src/bindle-contract.js";
import {
	type HostedPrimitiveClaim,
	hostedAlchemyPrimitive,
	hostedPrimitiveDigest,
} from "../src/hosted-primitive.js";
import { createAlchemyTestHarness } from "../src/test-harness/index.js";

const requirements = {
	assessRequirements: () => ({ status: "supported" as const }),
};
const revision = `sha256:${"a".repeat(64)}`;
const app = bindle("shop", (b) => ({
	safety: b.guardrail().allow("check"),
	trial: b.experiment().allow("assign", "expose", "analyze"),
	plugin: b.wasmComponent({
		source: "./checkout.wasm",
		witWorld: "shop:checkout/checkout",
		endpoints: { http: { port: 65535 }, internal: {} },
	}),
}));

it("deploys and destroys distinct native resources with exact grants, keeping source configuration out of provider state", async () => {
	const verified: HostedPrimitiveClaim[] = [];
	const host = {
		revision,
		verify: (claim: HostedPrimitiveClaim) => {
			verified.push(claim);
			return (
				Object.isFrozen(claim) && Object.isFrozen(claim.declaration.annotations)
			);
		},
	};
	const guard = hostedAlchemyPrimitive("guardrail", "Shop.Guardrail", {
		...host,
		operations: ["check"],
	});
	const experiment = hostedAlchemyPrimitive("experiment", "Shop.Experiment", {
		...host,
		operations: ["assign", "expose", "analyze"],
	});
	const component = hostedAlchemyPrimitive("wasm-component", "Shop.Component", {
		...host,
		operations: [],
	});
	const mappings = {
		guardrail: guard.mapping,
		experiment: experiment.mapping,
		"wasm-component": component.mapping,
	};
	const report = describeAlchemyPrimitiveSupport<unknown, unknown, unknown>(
		CATALOG_ROWS,
		mappings,
	);
	expect(
		report
			.filter((row) => row.status !== "unsupported")
			.map((row) => row.kind)
			.sort(),
	).toEqual(["experiment", "guardrail", "wasm-component"]);
	const deployedProps: object[] = [];
	const deleted: string[] = [];
	const lifecycle = {
		reconcile: ({ news }: { news: { name: string } }) =>
			Effect.sync(() => {
				deployedProps.push(news);
				return { endpoint: `https://host.test/${news.name}` };
			}),
		delete: ({ output }: { output: { endpoint: string } }) =>
			Effect.sync(() => {
				deleted.push(output.endpoint);
			}),
	};
	const providers = Layer.mergeAll(
		Provider.succeed(guard.resource, lifecycle),
		Provider.succeed(experiment.resource, lifecycle),
		Provider.succeed(component.resource, lifecycle),
	);
	const harness = createAlchemyTestHarness({ providers });
	await harness.withProviderSession(async (session) => {
		const deployed = await session.deploy(
			"hosted",
			Effect.gen(function* () {
				const { primary } = yield* mapBindleToAlchemy(
					app,
					mappings,
					requirements,
				);
				if (!primary.plugin || !primary.safety || !primary.trial)
					throw new Error("missing resource");
				const trial = primary.trial;
				const { plugin, safety, trial: trialDeclaration } = app.resources;
				if (!plugin || !safety || !trialDeclaration)
					throw new Error("missing claim");
				expect(() =>
					experiment.endpoint(trial, "different", trialDeclaration),
				).toThrow();
				expect(() =>
					experiment.endpoint(trial, app.name, {
						...trialDeclaration,
						declaredAllow: ["assign"],
					}),
				).toThrow();
				expect(() =>
					guard.endpoint(trial, app.name, trialDeclaration),
				).toThrow();
				return {
					plugin: component.endpoint(primary.plugin, app.name, plugin),
					safety: guard.endpoint(primary.safety, app.name, safety),
					trial: experiment.endpoint(primary.trial, app.name, trialDeclaration),
				};
			}),
		);
		expect(deployed.outputs).toEqual({
			plugin: "https://host.test/plugin",
			safety: "https://host.test/safety",
			trial: "https://host.test/trial",
		});
		await deployed.destroy();
	});
	expect(deleted.sort()).toEqual([
		"https://host.test/plugin",
		"https://host.test/safety",
		"https://host.test/trial",
	]);
	expect(deployedProps).toEqual(
		expect.arrayContaining([
			expect.objectContaining({
				kind: "guardrail",
				operations: ["check"],
				revision,
			}),
			expect.objectContaining({
				kind: "experiment",
				operations: ["assign", "expose", "analyze"],
				revision,
			}),
			expect.objectContaining({
				kind: "wasm-component",
				operations: [],
				revision,
			}),
		]),
	);
	const expected = JSON.parse(
		readFileSync(
			new URL(
				"../../alchemy-contracts/data-models/fixtures/hosted_primitive_props/valid/example.json",
				import.meta.url,
			),
			"utf8",
		),
	);
	expect(deployedProps).toContainEqual(expected);
	expect(JSON.stringify(deployedProps)).not.toContain("checkout.wasm");
	expect(
		verified.some(
			(claim) =>
				claim.declaration.annotations[0]?.config &&
				JSON.stringify(claim).includes("checkout.wasm"),
		),
	).toBe(true);
});

it.each(["refuse", "throw", "async", "revoke"] as const)(
	"fails closed before registration on %s",
	async (mode) => {
		let attempts = 0;
		const host = hostedAlchemyPrimitive("guardrail", "Shop.Guardrail", {
			operations: ["check"],
			revision,
			verify: () => {
				if (mode === "throw") throw new Error("private detail");
				if (mode === "async") return Promise.reject(new Error("late")) as never;
				return mode === "revoke" && ++attempts === 1;
			},
		});
		const stack = {
			name: "Test",
			stage: "test",
			resources: {},
			actions: {},
			bindings: {},
		};
		const plan = () =>
			mapBindleToAlchemy(
				bindle("shop", (b) => ({ safety: b.guardrail().allow("check") })),
				{ guardrail: host.mapping },
				requirements,
			);
		await expect(
			Promise.resolve().then(() =>
				Effect.runPromise(
					plan().pipe(
						Effect.provideService(StackContext, stack),
						Effect.provide(
							Provider.succeed(host.resource, {
								reconcile: () => Effect.die("unexpected"),
								delete: () => Effect.void,
							}),
						),
					),
				),
			),
		).rejects.toThrow("verification");
		expect(stack.resources).toEqual({});
	},
);

it("rejects unpinned revisions, wrong kinds, undeclared operations and malformed WASI configurations", () => {
	const host = { revision, verify: () => true };
	expect(() =>
		hostedAlchemyPrimitive("guardrail", "Shop.Guardrail", {
			operations: ["check"],
			...host,
			revision: "latest",
		}),
	).toThrow();
	const guard = hostedAlchemyPrimitive("guardrail", "Shop.Guardrail", {
		...host,
		operations: ["check"],
	});
	const component = hostedAlchemyPrimitive("wasm-component", "Shop.Component", {
		...host,
		operations: [],
	});
	const one = bindle("shop", (b) => ({ safety: b.guardrail().allow("check") }));
	expect(() =>
		mapBindleToAlchemy(one, { guardrail: component.mapping }, requirements),
	).toThrow();
	const safety = one.resources.safety;
	if (!safety) throw new Error("missing guardrail");
	for (const declaredAllow of [["assign"], ["check", "check"]]) {
		expect(() =>
			mapBindleToAlchemy(
				{ ...one, resources: { safety: { ...safety, declaredAllow } } },
				{ guardrail: guard.mapping },
				requirements,
			),
		).toThrow();
	}
	const wasm = bindle("shop", (b) => ({
		plugin: b.wasmComponent({ source: "demo.wasm" }),
	}));
	if (!wasm.resources.plugin) throw new Error("missing component");
	const valid = {
		runtime: "wasm",
		kind: "wasm-component",
		source: "demo.wasm",
	};
	for (const config of [
		{},
		{ ...valid, runtime: "oci" },
		{ ...valid, source: "" },
		{ ...valid, witWorld: 1 },
		{ ...valid, endpoints: [] },
		...[
			null,
			"host",
			{ port: 0 },
			{ port: 65536 },
			{ port: 1.5 },
			{ port: "1" },
			{ unexpected: 1 },
		].map((http) => ({ ...valid, endpoints: { http } })),
		{ ...valid, extra: true },
	]) {
		const plugin = {
			...wasm.resources.plugin,
			annotations: [{ provider: "hobo", option: "dependency", config }],
		};
		expect(() =>
			mapBindleToAlchemy(
				{ ...wasm, resources: { plugin } },
				{ "wasm-component": component.mapping },
				requirements,
			),
		).toThrow();
	}
});

it("reports only the host's explicit subset for every combination of experiment grants", () => {
	const verbs = ["assign", "expose", "analyze"] as const;
	for (let mask = 0; mask < 8; mask++) {
		const operations = verbs.filter((_, i) => mask & (1 << i));
		const { mapping } = hostedAlchemyPrimitive("experiment", "Shop.Trial", {
			revision,
			verify: () => true,
			operations,
		});
		const registered = operations.slice();
		operations.length = 0;
		const row = describeAlchemyPrimitiveSupport(CATALOG_ROWS, {
			experiment: mapping,
		}).find((r) => r.kind === "experiment");
		expect(row?.supportedOperations).toEqual(registered);
		expect(row?.status).toBe("partial");
		for (let request = 0; request < 8; request++) {
			const requested = verbs.filter((_, i) => request & (1 << i));
			const definition = bindle("shop", (b) => ({
				trial: b.experiment().allow(...requested),
			}));
			const plan = () =>
				mapBindleToAlchemy(definition, { experiment: mapping }, requirements);
			if ((request & ~mask) === 0) expect(plan).not.toThrow();
			else expect(plan).toThrow("does not support operation");
		}
	}
});

it("derives the same digest for reordered objects while retaining grant order", () => {
	const declaration = app.resources.trial;
	if (!declaration) throw new Error("missing trial");
	const claim = {
		bindleName: app.name,
		declaration,
		resourceType: "Shop.Trial",
		revision,
	};
	const reordered = {
		revision,
		resourceType: claim.resourceType,
		declaration: {
			kind: declaration.kind,
			stableId: declaration.stableId,
			name: declaration.name,
			annotations: declaration.annotations,
			dependsOn: declaration.dependsOn,
			declaredAllow: declaration.declaredAllow,
		},
		bindleName: app.name,
	};
	expect(hostedPrimitiveDigest(reordered)).toBe(hostedPrimitiveDigest(claim));
	expect(
		hostedPrimitiveDigest({
			...claim,
			declaration: {
				...declaration,
				declaredAllow: [...declaration.declaredAllow].reverse(),
			},
		}),
	).not.toBe(hostedPrimitiveDigest(claim));
});
it("does not read accessor-backed or inherited host evidence", () => {
	let reads = 0;
	const host = { revision, operations: ["check"] as const, verify: () => true };
	for (const key of Object.keys(host)) {
		const executable = Object.defineProperty({ ...host }, key, {
			get() {
				reads++;
				return undefined;
			},
		});
		expect(() =>
			hostedAlchemyPrimitive("guardrail", "Shop.Guardrail", executable),
		).toThrow();
	}
	expect(reads).toBe(0);
	expect(() =>
		hostedAlchemyPrimitive("guardrail", "Shop.Guardrail", Object.create(host)),
	).toThrow();
});
