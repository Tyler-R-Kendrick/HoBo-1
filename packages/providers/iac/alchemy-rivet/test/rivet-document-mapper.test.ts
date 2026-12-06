import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DurableObjectResource, Providers } from "@alchemy.run/rivet";
import {
	alchemyTarget,
	createAlchemyIacProvider,
	type FinancialPlan,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import { createRivetDocumentActor } from "@hobo/runtime-rivet";
import { inMemoryState, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { setup } from "rivetkit";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import {
	createIacFinancialServices,
	type IacFinancialServicesOptions,
} from "../../../../economics/broker/src/iac-financial-services.js";
import {
	makeScenario,
	perUnitCharge,
	rehashScenario,
	usage,
	workload,
} from "../../../../economics/pricing/test/fixtures.js";
import { describeRivetPrimitiveSupport } from "../src/rivet.js";
import {
	bindRivetDocumentSource,
	createRivetDocumentMapper,
	type RivetDocumentSource,
} from "../src/rivet-document-mapper.js";
import { testStateOwnership } from "./route-fixture.js";

const digest = `sha256:${"a".repeat(64)}`;
function fixture() {
	const binding = createRivetDocumentActor({
		actorName: "orders",
		semanticDigest: digest,
		maxInFlight: 2,
		timeoutMs: 1000,
		authorize: () => true,
	});
	const registry = setup({ use: { orders: binding.actor }, noWelcome: true });
	const source: RivetDocumentSource = {
		main: "/src/document-main.ts",
		resourceName: "orders",
		bindleName: "shop",
		sourceDigest: digest,
		sourceFence: {
			sourceDigest: digest,
			environmentDigest: binding.semanticDigest,
			proofRef: "host:document-source",
			verify: () => true,
		},
		poolDigest: `sha256:${"b".repeat(64)}`,
		isolationDigest: `sha256:${"c".repeat(64)}`,
		poolHost: {
			deployExternal: () => Effect.void,
			deployCrate: () => Effect.void,
		},
		registry,
		binding,
		verifySource: (claim) =>
			claim.binding === binding && claim.registry === registry,
	};
	return { binding, source };
}
it("reports exactly the document operations supported by the selected mapper", () => {
	const f = fixture();
	const [support] = describeRivetPrimitiveSupport(
		[{ factory: "data", allowVerbs: ["read", "write", "query", "admin"] }],
		{ data: createRivetDocumentMapper(f.source) },
	);
	expect(support).toMatchObject({
		status: "partial",
		supportedOperations: ["read", "write"],
		unsupportedOperations: ["query", "admin"],
	});
	expect(support?.reason).toContain(
		"application dependency bindings are unsupported",
	);
	for (const operation of ["query", "admin"] as const) {
		const request = bindle("shop", (b) => ({
			orders: b.data().allow(operation),
		}));
		expect(() =>
			mapBindleToAlchemy(
				request,
				{ data: createRivetDocumentMapper(f.source) },
				{ assessRequirements: () => ({ status: "supported" }) },
			),
		).toThrow("PRIMITIVE_UNSUPPORTED");
	}
	const mapper = createRivetDocumentMapper(f.source);
	const declaration = {
		kind: "data",
		name: "orders",
		stableId: "data:orders",
		declaredAllow: ["read"],
		dependsOn: [],
		annotations: [],
	};
	const input = {
		bindleName: "shop",
		declaration,
		requirements: {},
		entrypoint: undefined,
		dependencyDeclarations: {},
	};
	const validate = mapper.validate;
	if (!validate) throw new Error("mapper validation missing");
	for (const declaredAllow of [["query"], ["read", "read"]]) {
		const invalid = {
			...input,
			declaration: { ...declaration, declaredAllow },
		};
		expect(() => validate(invalid)).toThrow("PRIMITIVE_UNSUPPORTED");
		expect(() => mapper.build({ ...invalid, dependencies: {} })).toThrow(
			"PRIMITIVE_UNSUPPORTED",
		);
	}
	const disguisedAllow = ["query"];
	Object.defineProperty(disguisedAllow, "some", { value: () => false });
	const disguised = {
		...input,
		declaration: { ...declaration, declaredAllow: disguisedAllow },
	};
	expect(() => validate(disguised)).toThrow("PRIMITIVE_UNSUPPORTED");
	expect(() => mapper.build({ ...disguised, dependencies: {} })).toThrow(
		"PRIMITIVE_UNSUPPORTED",
	);
	expect(() =>
		validate({
			...input,
			declaration: { ...declaration, stableId: "data:other" },
		}),
	).toThrow("PRIMITIVE_UNSUPPORTED");
	expect(() =>
		bindRivetDocumentSource({ ...f.source, binding: { ...f.binding } }),
	).toThrow("RIVET_SOURCE_MISMATCH");
	expect(() =>
		bindRivetDocumentSource({
			...f.source,
			sourceFence: {
				...f.source.sourceFence,
				environmentDigest: `sha256:${"f".repeat(64)}`,
			},
		}),
	).toThrow("RIVET_SOURCE_MISMATCH");
	expect(() =>
		bindRivetDocumentSource({ ...f.source, verifySource: () => false }),
	).toThrow("RIVET_SOURCE_UNVERIFIED");
});

it("maps and prices the exact Rivet document actor inventory", async () => {
	const f = fixture();
	const providers = Layer.effect(
		Providers,
		Provider.collection([DurableObjectResource]),
	).pipe(
		Layer.provide(
			Provider.succeed(DurableObjectResource, {
				reconcile: () =>
					Effect.succeed({
						name: "orders",
						pool: "pool",
						endpoint: "https://rivet.test",
						namespace: "test",
						token: undefined,
					}),
				delete: () => Effect.void,
			}),
		),
	);
	const stack = Stack(
		"Documents",
		{ providers, state: inMemoryState() },
		mapBindleToAlchemy(
			bindle("shop", (b) => ({ orders: b.data().allow("read", "write") })),
			{ data: createRivetDocumentMapper(f.source) },
			{ assessRequirements: () => ({ status: "supported" }) },
		).pipe(Effect.map(() => ({}))),
	);
	const directory = mkdtempSync(join(tmpdir(), "hobo-rivet-document-plan-"));
	const previous = process.env.ALCHEMY_HOME;
	process.env.ALCHEMY_HOME = join(directory, "auth");
	const plans: FinancialPlan[] = [];
	try {
		const provider = createAlchemyIacProvider({
			stack,
			stateOwnership: testStateOwnership,
			runtimeLayer: Alchemist.layer(),
			runtimeDirectory: join(directory, "runtime"),
			target: alchemyTarget({
				targetId: "yard",
				tenantId: "tenant-a",
				stackName: "Documents",
				stage: "test",
				programResourceId: "document",
				sourceDigest: digest,
				inventoryEvidenceRef: "inventory:1",
				resources: [
					{
						resourceId: "orders",
						resourceType: "Rivet.DurableObject",
						providerId: "rivet",
						providerAccountRef: "account-a",
						productId: "actor",
					},
				],
			}),
			composite: {
				proofRef: "host:document-source",
				environmentDigest: f.binding.semanticDigest,
				sourceRequirements: [
					{
						resourceId: "orders",
						resourceType: "Rivet.DurableObject",
						bindleName: "shop",
						applicationName: "orders",
						sourceKind: "rivet-document",
						sourcePath: f.source.main,
					},
				],
				verifyEnvironment: () => true,
				verifyPlan: ({ sourceClaims }) =>
					sourceClaims.length === 1 &&
					sourceClaims[0]?.sourceKind === "rivet-document",
			},
			financial: {
				assess: (plan) => {
					plans.push(plan);
					return { inventory: plan };
				},
				admit: async () => {
					throw new Error("unexpected admission");
				},
				revalidate: () => true,
				uncertain: () => {},
			},
		});
		expect(
			(
				await provider.preview({
					programId: "document",
					deploymentId: "d",
					resourceId: "document",
					provider: "rivet",
					driver: "external",
					action: "apply",
					stackName: "Documents",
				})
			).changes,
		).toBe(1);
		const plan = plans[0];
		if (!plan) throw new Error("missing financial plan");
		expect(plan.resources.map((resource) => resource.resourceId)).toEqual([
			"orders",
		]);
		const base = {
			authority: {} as IacFinancialServicesOptions["authority"],
			now: () => "2026-01-02T00:00:00Z",
			verifyLiability: () => false,
			authorize: () => {
				throw new Error("unexpected authorization");
			},
			issueLiability: () => {
				throw new Error("unexpected liability");
			},
		};
		expect(createIacFinancialServices(base).assess(plan)).toMatchObject({
			quote: { ok: false, code: "PRICING_MODEL_UNAVAILABLE" },
			budget: { evaluation: "not-evaluated" },
		});
		const unpriced = {
			authorize: () => {
				throw new Error("unexpected authorization");
			},
		};
		expect(
			createIacFinancialServices({ ...base, unpriced }).assess(plan),
		).toMatchObject({
			admissionPath: {
				kind: "unpriced-policy",
				budget: "bypassed-if-authorized",
			},
		});
		const scenario = makeScenario({
			charges: [perUnitCharge("runtime", "minute", "0.25")],
			candidate: [workload("agreement-a", [usage("minute", "4", "minute")])],
		});
		const product = scenario.catalog?.products[0];
		const agreement = scenario.state?.agreements[0];
		const candidate = scenario.candidate[0];
		if (!product || !agreement || !candidate)
			throw new Error("invalid pricing fixture");
		product.id = "actor";
		product.providerId = "rivet";
		agreement.productId = "actor";
		candidate.productRef = "actor";
		rehashScenario(scenario);
		const pricing = { modelId: "terms", revision: "1", scenario };
		expect(
			createIacFinancialServices({
				...base,
				unpriced,
				pricing: { ...pricing, bindings: [] },
			}).assess(plan),
		).toMatchObject({
			quote: { ok: false, code: "TARGET_PRICING_INCOMPLETE" },
			admissionPath: { kind: "unavailable" },
		});
		expect(
			createIacFinancialServices({
				...base,
				pricing: {
					...pricing,
					bindings: [{ resourceId: "orders", candidateIndex: 0 }],
				},
			}).assess(plan),
		).toMatchObject({
			quote: { ok: true },
			admissionPath: { kind: "bounded-budget" },
		});
	} finally {
		if (previous === undefined) delete process.env.ALCHEMY_HOME;
		else process.env.ALCHEMY_HOME = previous;
		rmSync(directory, { recursive: true, force: true });
	}
}, 30_000);
