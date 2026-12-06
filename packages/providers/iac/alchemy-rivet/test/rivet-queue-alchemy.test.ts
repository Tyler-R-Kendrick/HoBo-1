import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DurableObjectResource, Providers } from "@alchemy.run/rivet";
import { DURABLE_QUEUE_MAX_LIMITS } from "@hobo/core";
import {
	alchemyTarget,
	createAlchemyIacProvider,
	describeAlchemyPrimitiveSupport,
	type FinancialPlan,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import { inMemoryState, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { setup } from "rivetkit";
import { expect, test } from "vitest";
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

import {
	bindRivetDurableQueueSource,
	createRivetDurableQueueActor,
	createRivetDurableQueueMapper,
	type RivetDurableQueueSource,
	rivetDurableQueueResource,
} from "../src/index.js";
import { testStateOwnership } from "./route-fixture.js";

const sourceDigest = `sha256:${"a".repeat(64)}`;
function fixture(
	allow: readonly ("enqueue" | "dequeue")[] = ["enqueue", "dequeue"],
) {
	const binding = createRivetDurableQueueActor({
		actorName: "jobs",
		queueKey: "jobs",
		semanticDigest: sourceDigest,
		allow,
		limits: DURABLE_QUEUE_MAX_LIMITS,
		now: () => 1000,
		maxInFlight: 2,
		timeoutMs: 1000,
		authorize: () => true,
	});
	const registry = setup({ use: { jobs: binding.actor }, noWelcome: true });
	const calls: string[] = [];
	const source: RivetDurableQueueSource = {
		main: "/src/queue-main.ts",
		resourceName: "jobs",
		bindleName: "jobs-app",
		sourceDigest,
		sourceFence: {
			sourceDigest,
			environmentDigest: binding.semanticDigest,
			proofRef: "host:queue-source",
			verify: () => true,
		},
		poolDigest: `sha256:${"b".repeat(64)}`,
		isolationDigest: `sha256:${"c".repeat(64)}`,
		poolHost: {
			deployExternal: ({ main }) =>
				Effect.sync(() => {
					calls.push(main);
				}),
			deployCrate: () => Effect.void,
		},
		registry,
		binding,
		verifySource: (claim) =>
			claim.binding === binding && claim.registry === registry,
	};
	return { binding, registry, calls, source };
}

test.each([
	{ allow: [], supported: [], unsupported: ["enqueue", "dequeue"] },
	{ allow: ["enqueue"], supported: ["enqueue"], unsupported: ["dequeue"] },
	{ allow: ["dequeue"], supported: ["dequeue"], unsupported: ["enqueue"] },
	{
		allow: ["enqueue", "dequeue"],
		supported: ["enqueue", "dequeue"],
		unsupported: [],
	},
] as const)("reports only the queue actor's granted operations: $allow", ({
	allow,
	supported,
	unsupported,
}) => {
	const f = fixture(allow);
	const mapper = createRivetDurableQueueMapper(f.source);
	const [queue] = describeAlchemyPrimitiveSupport(
		[{ factory: "queue", allowVerbs: ["enqueue", "dequeue"] }],
		{ queue: mapper },
	);
	expect(queue).toMatchObject({
		supportedOperations: supported,
		unsupportedOperations: unsupported,
	});
});

test("queue source binds the exact actor, registry and semantic environment", () => {
	const f = fixture();
	expect(bindRivetDurableQueueSource(f.source).binding).toBe(f.binding);
	expect(() =>
		bindRivetDurableQueueSource({ ...f.source, binding: { ...f.binding } }),
	).toThrow("RIVET_SOURCE_MISMATCH");
	expect(() =>
		bindRivetDurableQueueSource({ ...f.source, resourceName: "other" }),
	).toThrow("RIVET_SOURCE_MISMATCH");
	expect(() =>
		bindRivetDurableQueueSource({
			...f.source,
			sourceFence: {
				...f.source.sourceFence,
				environmentDigest: `sha256:${"f".repeat(64)}`,
			},
		}),
	).toThrow("RIVET_SOURCE_MISMATCH");
	expect(() =>
		bindRivetDurableQueueSource({ ...f.source, verifySource: () => false }),
	).toThrow("RIVET_SOURCE_UNVERIFIED");
	const registry = setup({
		use: { jobs: f.binding.actor, extra: f.binding.actor },
		noWelcome: true,
	});
	expect(() =>
		bindRivetDurableQueueSource({
			...f.source,
			registry,
			verifySource: () => true,
		}),
	).toThrow("RIVET_SOURCE_MISMATCH");
});

test("source revocation prevents the Alchemy queue resource from deploying", async () => {
	const f = fixture();
	let allowed = true;
	const resource = rivetDurableQueueResource({
		...f.source,
		verifySource: () => allowed,
	});
	allowed = false;
	await expect(
		Effect.runPromise(
			resource.pipe(
				Effect.provideService(Providers, {
					kind: "ProviderCollection",
					get: () => undefined,
					providers: {},
				}),
			),
		),
	).rejects.toThrow("RIVET_SOURCE_UNVERIFIED");
	expect(f.calls).toEqual([]);
});

test("Alchemy previews the queue as a Rivet DurableObject with its source claim", async () => {
	const f = fixture();
	const providers = Layer.effect(
		Providers,
		Provider.collection([DurableObjectResource]),
	).pipe(
		Layer.provide(
			Provider.succeed(DurableObjectResource, {
				reconcile: () =>
					Effect.succeed({
						name: "jobs",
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
		"Queue",
		{ providers, state: inMemoryState() },
		mapBindleToAlchemy(
			bindle("jobs-app", (b) => ({
				jobs: b.queue().allow("enqueue", "dequeue"),
			})),
			{ queue: createRivetDurableQueueMapper(f.source) },
			{ assessRequirements: () => ({ status: "supported" }) },
		).pipe(Effect.map(() => ({}))),
	);
	const directory = mkdtempSync(join(tmpdir(), "hobo-rivet-queue-alchemy-"));
	const previous = process.env.ALCHEMY_HOME;
	process.env.ALCHEMY_HOME = join(directory, "auth");
	const observed: unknown[] = [];
	const financialPlans: FinancialPlan[] = [];
	try {
		const provider = createAlchemyIacProvider({
			stateOwnership: testStateOwnership,
			stack,
			runtimeLayer: Alchemist.layer(),
			runtimeDirectory: directory,
			composite: {
				proofRef: "host:queue-source",
				environmentDigest: f.binding.semanticDigest,
				sourceRequirements: [
					{
						resourceId: "jobs",
						resourceType: "Rivet.DurableObject",
						bindleName: "jobs-app",
						applicationName: "jobs",
						sourceKind: "rivet-wit-queue",
						sourcePath: f.source.main,
					},
				],
				verifyEnvironment: () => true,
				verifyPlan: ({ sourceClaims }) => {
					observed.push(...sourceClaims);
					return (
						sourceClaims.length === 1 &&
						sourceClaims[0]?.sourceKind === "rivet-wit-queue"
					);
				},
			},
			target: alchemyTarget({
				targetId: "yard",
				tenantId: "tenant-a",
				stackName: "Queue",
				stage: "test",
				programResourceId: "queue",
				sourceDigest,
				inventoryEvidenceRef: "inventory:1",
				resources: [
					{
						resourceId: "jobs",
						resourceType: "Rivet.DurableObject",
						providerId: "rivet",
						providerAccountRef: "account-a",
						productId: "actor",
					},
				],
			}),
			financial: {
				assess: (inventory) => {
					financialPlans.push(inventory);
					return { inventory };
				},
				admit: async () => {
					throw new Error("unexpected admission");
				},
				revalidate: () => true,
				uncertain: () => {},
			},
		});
		const result = await provider.preview({
			programId: "queue",
			deploymentId: "d",
			resourceId: "queue",
			provider: "rivet",
			driver: "external",
			action: "apply",
			stackName: "Queue",
		});
		expect(result.changes).toBe(1);

		const plan = financialPlans[0];
		if (!plan) throw new Error("financial preview missing");
		expect(plan.resources.map((resource) => resource.resourceId)).toEqual([
			"jobs",
		]);
		const base = {
			authority: {} as IacFinancialServicesOptions["authority"],
			now: () => "2026-01-02T00:00:00Z",
			verifyLiability: () => false,
			authorize: () => {
				throw new Error("unexpected authorization");
			},
			issueLiability: () => {
				throw new Error("unexpected liability request");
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
			budget: { evaluation: "not-evaluated", reservation: "not-created" },
		});
		const scenario = makeScenario({
			charges: [perUnitCharge("runtime", "minute", "0.25")],
			candidate: [workload("agreement-a", [usage("minute", "4", "minute")])],
		});
		const product = scenario.catalog?.products[0];
		const agreement = scenario.state?.agreements[0];
		const candidate = scenario.candidate[0];
		if (!product || !agreement || !candidate)
			throw new Error("pricing fixture incomplete");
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
			admissionPath: { kind: "unavailable", code: "TARGET_PRICING_INCOMPLETE" },
		});
		expect(
			createIacFinancialServices({
				...base,
				pricing: {
					...pricing,
					bindings: [{ resourceId: "jobs", candidateIndex: 0 }],
				},
			}).assess(plan),
		).toMatchObject({
			quote: { ok: true },
			admissionPath: { kind: "bounded-budget", budget: "evaluation-required" },
			budget: { evaluation: "not-evaluated" },
		});

		expect(f.calls).toEqual([f.source.main]);
		expect(observed).toContainEqual(
			expect.objectContaining({
				resourceId: "jobs",
				resourceType: "Rivet.DurableObject",
				sourceKind: "rivet-wit-queue",
				sourcePath: f.source.main,
				sourceDigest,
			}),
		);
	} finally {
		if (previous === undefined) delete process.env.ALCHEMY_HOME;
		else process.env.ALCHEMY_HOME = previous;
		rmSync(directory, { recursive: true, force: true });
	}
});

test("the Bindle mapper reports its exact supported operations and rejects other queues", () => {
	const f = fixture();
	const mapper = createRivetDurableQueueMapper(f.source);
	const report = describeAlchemyPrimitiveSupport(
		[{ factory: "queue", allowVerbs: ["enqueue", "dequeue"] }],
		{ queue: mapper },
	);
	expect(report[0]).toMatchObject({
		kind: "queue",
		status: "partial",
		resourceTypes: ["Rivet.DurableObject"],
		supportedOperations: ["enqueue", "dequeue"],
		bindsEntrypoint: false,
	});
	expect(() =>
		mapBindleToAlchemy(
			bindle("wrong-app", (b) => ({ jobs: b.queue().allow("enqueue") })),
			{ queue: mapper },
			{ assessRequirements: () => ({ status: "supported" }) },
		),
	).toThrow("PRIMITIVE_UNSUPPORTED");
	expect(() =>
		mapBindleToAlchemy(
			bindle("jobs-app", (b) => ({ wrong: b.queue().allow("enqueue") })),
			{ queue: mapper },
			{ assessRequirements: () => ({ status: "supported" }) },
		),
	).toThrow("PRIMITIVE_UNSUPPORTED");
});

test("the queue mapper refuses unsupported verbs and unbound dependencies", () => {
	const f = fixture();
	const mapper = createRivetDurableQueueMapper(f.source);
	const input = {
		bindleName: "jobs-app",
		declaration: {
			kind: "queue",
			name: "jobs",
			stableId: "queue:jobs",
			declaredAllow: ["purge"],
			dependsOn: [],
			annotations: [],
		},
		requirements: {},
		entrypoint: undefined,
		dependencyDeclarations: {},
	};
	expect(() => mapper.validate?.(input)).toThrow("PRIMITIVE_UNSUPPORTED");
	const forged = ["purge", "purge"];
	Object.defineProperty(forged, "some", { value: () => false });
	Object.defineProperty(forged, "includes", { value: () => true });
	expect(() =>
		mapper.validate?.({
			...input,
			declaration: { ...input.declaration, declaredAllow: forged },
		}),
	).toThrow("PRIMITIVE_UNSUPPORTED");
	let invoked = false;
	const accessor = ["enqueue", "dequeue"];
	Object.defineProperty(accessor, "0", {
		enumerable: true,
		get() {
			invoked = true;
			return "enqueue";
		},
	});
	expect(() =>
		mapper.validate?.({
			...input,
			declaration: { ...input.declaration, declaredAllow: accessor },
		}),
	).toThrow("PRIMITIVE_UNSUPPORTED");
	expect(invoked).toBe(false);
	expect(() =>
		mapper.validate?.({
			...input,
			declaration: {
				...input.declaration,
				declaredAllow: ["enqueue", "enqueue"],
			},
		}),
	).toThrow("PRIMITIVE_UNSUPPORTED");
	expect(() =>
		mapBindleToAlchemy(
			bindle("jobs-app", (b) => ({ jobs: b.queue().allow("enqueue") })),
			{ queue: mapper },
			{ assessRequirements: () => ({ status: "supported" }) },
		),
	).toThrow("PRIMITIVE_UNSUPPORTED");
	expect(() =>
		mapper.build({
			...input,
			declaration: {
				...input.declaration,
				declaredAllow: ["enqueue", "dequeue"],
			},
			dependencies: { other: Object.create(null) },
		}),
	).toThrow("BINDLE_GRAPH_UNSUPPORTED");
});
