/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion */

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DurableObjectResource, Providers } from "@alchemy.run/rivet";
import { PoolHost } from "@alchemy.run/rivet/Host";
import { create } from "@bufbuild/protobuf";
import { bindle, sessionReplay } from "@hobo/bindles";
import {
	createAlchemyIacProvider,
	type FinancialPlan,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import { inMemoryState, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
import { Self } from "alchemy/Self";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { expect, it, vi } from "vitest";
import {
	createIacFinancialServices,
	type IacFinancialServicesOptions,
} from "../../../../economics/broker/src/iac-financial-services.js";
import {
	BudgetLedgerSnapshotSchema,
	BudgetProviderAccountSchema,
	createSqliteBudgetAdmissionAuthority,
	HostingPolicyProofSchema,
	hostingQuoteDigest,
	IacTargetLiabilityEvidenceSchema,
	IacUnpricedPolicyProofSchema,
	IacUnpricedScopeProofSchema,
} from "../../../../economics/broker/src/index.js";
import { createDirectRoutePort } from "../../../../economics/dispatcher/src/iac-route.js";
import { createSqliteIacRouteAuthority } from "../../../../economics/dispatcher/src/iac-route-sqlite.js";
import { rankIacTargets } from "../../../../economics/dispatcher/src/iac-target-routing.js";
import {
	makeScenario,
	perUnitCharge,
	rehashScenario,
	usage,
	workload,
} from "../../../../economics/pricing/test/fixtures.js";
import {
	createRivetWebSocketKvDurableObject,
	type RivetWebSocketKvBinding,
} from "../src/rivet-websocket-durable-object.js";
import { createRivetWebSocketKvBindleMappers } from "../src/rivet-websocket-kv-bindle-mapper.js";
import { testStateOwnership } from "./route-fixture.js";
import {
	actorTarget,
	fixtureProviders,
	previewFinancial,
	previewProgram,
} from "./support/preview-fixture.js";

type MutableFinancialOptions = {
	-readonly [K in keyof IacFinancialServicesOptions]: IacFinancialServicesOptions[K];
};

function setup(verifyProgram: () => boolean = () => true) {
	const entrypoint = () => ({});
	const definition = bindle("chat", (b) => {
		const store = b.kv().allow("get", "set");
		return {
			websocket: b
				.websocket(entrypoint)
				.allow("accept", "send")
				.with(sessionReplay({ enabled: false }))
				.dependsOn(store),
			store,
		};
	});
	const pool = Layer.effect(
		PoolHost,
		Effect.gen(function* () {
			const self = yield* Self;
			const register: (
				deploy: () => Effect.Effect<void>,
			) => Effect.Effect<void> = Object.getOwnPropertyDescriptor(
				self,
				"registerPool",
			)?.value;
			yield* register(() => Effect.void);
			return {
				deployExternal: () => Effect.void,
				deployDockerfile: () => Effect.void,
				deployCrate: () => Effect.void,
			};
		}),
	);
	const object = createRivetWebSocketKvDurableObject({
		id: "websocket",
		main: "/src/chat.ts",
		definition,
		applicationName: "websocket",
		resourceName: "store",
		pool,
		storageOptions: {
			namespace: "chat:store",
			maxInFlight: 2,
			timeoutMs: 1000,
		},
		scopeLimits: { maxInFlight: 2, timeoutMs: 1000, verify: () => true },
		socketLimits: {
			connections: 2,
			topicsPerConnection: 2,
			frameBytes: 100,
			inFlight: 2,
			sendTimeoutMs: 1000,
		},
		callbackLimits: { inFlight: 2, timeoutMs: 1000 },
		component: {
			digest: `sha256:${"a".repeat(64)}`,
			imports: ["hobo:websocket/sockets@0.1.0", "hobo:keyvalue/store@0.1.0"],
			instantiate: async () => ({}),
		},
		verify: () => true,
		nextConnection: () => ({ id: "one", metadata: { path: "/" } }),
		observe: () => {},
	});
	const verifyBinding = vi.fn(
		({ kv }: { readonly kv: RivetWebSocketKvBinding | undefined }) =>
			kv?.namespace === "chat:store" &&
			kv.storageOptions.timeoutMs === 1000 &&
			kv.scopeLimits.maxInFlight === 2,
	);
	const mappers = createRivetWebSocketKvBindleMappers({
		object,
		definition,
		runtimeProgram: {
			fingerprint: `sha256:${"d".repeat(64)}`,
			verify: (proof) =>
				verifyProgram() &&
				Effect.isEffect(proof.effect) &&
				proof.source.resourceId === "websocket" &&
				proof.source.resourceType === "Rivet.DurableObject" &&
				proof.path.length === 2 &&
				proof.path[0] === "exports" &&
				proof.path[1] === "program",
		},
		sourceFence: {
			sourceDigest: `sha256:${"b".repeat(64)}`,
			environmentDigest: `sha256:${"c".repeat(64)}`,
			proofRef: "host:source",
			verify: () => true,
		},
		resourceTypes: ["Rivet.DurableObject"],
		verifyBinding,
	});
	return { definition, mappers, verifyBinding };
}

it("maps WebSocket and key-value declarations to the same real Alchemy object", async () => {
	const { definition, mappers, verifyBinding } = setup();
	const mapped = mapBindleToAlchemy(definition, mappers, {
		assessRequirements: () => ({ status: "supported" }),
	});
	const providers = fixtureProviders(
		"websocket",
		"https://example.test",
		"test",
	);
	const result = await Effect.runPromise(
		Effect.provide(mapped, providers).pipe(
			Effect.provideService(StackContext, {
				name: "App",
				stage: "test",
				resources: {},
				bindings: {},
				actions: {},
			}),
		),
	);
	expect(result.primary.websocket).toBe(result.primary.store);
	expect(result.primary.websocket).toMatchObject({
		FQN: "websocket",
		Type: "Rivet.DurableObject",
	});
	expect(result.resources).toHaveLength(1);
	expect(verifyBinding).toHaveBeenCalledWith(
		expect.objectContaining({
			kv: expect.objectContaining({
				resourceName: "store",
				namespace: "chat:store",
				allow: ["get", "set"],
			}),
		}),
	);
});

it("assesses and routes the mapped shared object with unknown or supplied pricing", async () => {
	let programAllowed = true;
	const { definition, mappers } = setup(() => programAllowed);
	const providers = fixtureProviders(
		"websocket",
		"https://example.test",
		"test",
	);
	const stack = Stack(
		"SocketApp",
		{ providers, state: inMemoryState() },
		mapBindleToAlchemy(definition, mappers, {
			assessRequirements: () => ({ status: "supported" }),
		}).pipe(Effect.map(() => ({}))),
	);
	const plans: FinancialPlan[] = [];
	const observedEffects: unknown[] = [];
	const directory = mkdtempSync(join(tmpdir(), "hobo-websocket-pricing-"));
	const previous = process.env.ALCHEMY_HOME;
	process.env.ALCHEMY_HOME = join(directory, "auth");
	try {
		const provider = createAlchemyIacProvider({
			stateOwnership: testStateOwnership,
			stack,
			runtimeLayer: Alchemist.layer(),
			runtimeDirectory: directory,
			composite: {
				proofRef: "host:source",
				environmentDigest: `sha256:${"c".repeat(64)}`,
				sourceRequirements: [
					{
						resourceId: "websocket",
						resourceType: "Rivet.DurableObject",
						bindleName: "chat",
						applicationName: "websocket",
						sourceKind: "rivet-native-websocket",
						sourcePath: "/src/chat.ts",
					},
				],
				verifyEnvironment: () => true,
				verifyPlan: ({ sourceClaims, effects }) => {
					observedEffects.push(...effects);
					return sourceClaims.length === 1;
				},
			},
			target: actorTarget({
				targetId: "yard",
				tenantId: "tenant-a",
				stackName: "SocketApp",

				programResourceId: "app",
				sourceDigest: `sha256:${"b".repeat(64)}`,
				inventoryEvidenceRef: "inventory:1",

				resourceId: "websocket",

				providerAccountRef: "account-a",
			}),
			financial: previewFinancial(plans),
		});
		const preview = await provider.preview(
			previewProgram("SocketApp", "app", "d"),
		);
		expect(preview.changes).toBe(1);
		expect(observedEffects).toContainEqual({
			kind: "expression",
			type: "host-attested-runtime-effect",
			fingerprint: `sha256:${"d".repeat(64)}`,
		});
		const plan = plans[0];
		if (!plan) throw new Error("missing financial plan");
		expect(plan.resources.map((resource) => resource.resourceId)).toEqual([
			"websocket",
		]);
		const financial = {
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
		expect(createIacFinancialServices(financial).assess(plan)).toMatchObject({
			quote: { ok: false, code: "PRICING_MODEL_UNAVAILABLE" },
			budget: { evaluation: "not-evaluated" },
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
		product.providerId = "fixture-host";
		agreement.productId = "actor";
		candidate.productRef = "actor";
		rehashScenario(scenario);
		const assessment = createIacFinancialServices({
			...financial,
			pricing: {
				modelId: "terms",
				revision: "1",
				scenario,
				bindings: [{ resourceId: "websocket", candidateIndex: 0 }],
			},
		}).assess(plan);
		expect(assessment).toMatchObject({
			quote: { ok: true },
			admissionPath: { kind: "bounded-budget" },
		});
		if (
			assessment.pricing.state.case !== "model" ||
			!assessment.pricing.state.value.scenario
		)
			throw new Error("pricing model missing");
		const { action, at, horizon } = assessment.pricing.state.value.scenario;
		expect(
			rankIacTargets({
				tenantId: "tenant-a",
				workloadRef: "workload:1",
				action,
				at,
				horizon,
				candidates: [
					{
						workloadRef: "workload:1",
						inventory: assessment.inventory,
						pricing: assessment.pricing,
					},
				],
			}).ranking.map((item) => item.targetId),
		).toEqual(["yard"]);
		const program = {
			programId: "app",
			deploymentId: "d",
			resourceId: "app",
			provider: "fixture-host",
			driver: "external",
			action: "apply" as const,
			stackName: "SocketApp",
		};
		await expect(provider.preview(program)).resolves.toMatchObject({
			changes: 1,
		});
		programAllowed = false;
		await expect(provider.preview(program)).rejects.toMatchObject({
			code: "PLAN_UNAVAILABLE",
		});
	} finally {
		if (previous === undefined) delete process.env.ALCHEMY_HOME;
		else process.env.ALCHEMY_HOME = previous;
		rmSync(directory, { recursive: true, force: true });
	}
});

it.each([
	"priced",
	"limited",
	"zero",
	"missing",
	"incomplete",
	"unpriced",
] as const)(
	"enforces shared-object admission with %s pricing",
	async (mode) => {
		const { definition, mappers } = setup();
		const directory = mkdtempSync(join(tmpdir(), "hobo-websocket-budget-"));
		const previous = process.env.ALCHEMY_HOME;
		process.env.ALCHEMY_HOME = join(directory, "auth");
		const now = "2026-01-02T00:00:00Z";
		const end = "2026-01-31T23:59:59Z";
		const limit = mode === "limited" ? 500_000 : 3_000_000;
		const authority = createSqliteBudgetAdmissionAuthority({
			path: join(directory, "budget.sqlite"),
			now: () => now,
			iacPricedSettlementTrust: { verify: () => false },
			unpricedScopeTrust: {
				verify: (proof) => proof.signature === "scope-signature",
				isCurrent: (proof) => proof.signature === "scope-signature",
				settlement: () => false,
			},
			snapshot: create(BudgetLedgerSnapshotSchema, {
				identity: {
					tenantId: "tenant-a",
					budgetId: "hosting",
					periodId: "2026-01",
					policyRevision: "r1",
				},
				limitMicros: limit,
				observedAt: "2026-01-01T00:00:00Z",
				validUntil: end,
				providerAccounts: [
					create(BudgetProviderAccountSchema, {
						providerAccountId: "account-a",
						limitMicros: limit,
					}),
				],
			}),
		});
		const routeAuthority = createSqliteIacRouteAuthority({
			path: join(directory, "route.sqlite"),
			verifyOperation: () => true,
		});
		let effects = 0;
		let reservedAtEffect = -1;
		let unboundedAtEffect = -1;
		try {
			const providers = Layer.effect(
				Providers,
				Provider.collection([DurableObjectResource]),
			).pipe(
				Layer.provide(
					Provider.succeed(DurableObjectResource, {
						reconcile: () =>
							Effect.sync(() => {
								effects++;
								const ledger = authority.read(now);
								reservedAtEffect = ledger.reservedMicros;
								unboundedAtEffect = ledger.unboundedExposureCount;
								return {
									name: "websocket",
									pool: "pool",
									endpoint: "https://example.test",
									namespace: "test",
									token: undefined,
								};
							}),
						delete: () => Effect.void,
					}),
				),
			);
			const stack = Stack(
				"SocketApp",
				{ providers, state: inMemoryState() },
				mapBindleToAlchemy(definition, mappers, {
					assessRequirements: () => ({ status: "supported" }),
				}).pipe(Effect.map(() => ({}))),
			);
			const scenario = makeScenario({
				charges: [
					perUnitCharge("runtime", "minute", mode === "zero" ? "0" : "0.25"),
				],
				candidate: [workload("agreement-a", [usage("minute", "4", "minute")])],
			});
			const product = scenario.catalog?.products[0];
			const agreement = scenario.state?.agreements[0];
			const candidate = scenario.candidate[0];
			if (!product || !agreement || !candidate)
				throw new Error("pricing fixture incomplete");
			product.id = "actor";
			product.providerId = "fixture-host";
			agreement.productId = "actor";
			candidate.productRef = "actor";
			rehashScenario(scenario);
			const financialOptions: MutableFinancialOptions = {
				authority,
				now: () => now,
				verifyLiability: () => true,
				issueLiability: ({ inventory, priced }) =>
					create(IacTargetLiabilityEvidenceSchema, {
						evidenceRef: "bound:1",
						targetId: inventory.targetId,
						tenantId: inventory.tenantId,
						planDigest: inventory.planDigest,
						inventoryHash: priced.inventoryHash,
						modelHash: priced.modelHash,
						quoteHash: priced.quote.quoteHash,
						maximumMicrosExact: 1_500_000n,
						observedAt: "2026-01-01T00:00:00Z",
						validUntil: end,
						providerAccounts: [
							{ providerAccountId: "account-a", liabilityMicros: 1_500_000 },
						],
					}),
				authorize: ({ requestDigest, quote, identity }) => ({
					gate: { effect: "allow", reasons: [], events: [] },
					proof: create(HostingPolicyProofSchema, {
						requestDigest,
						quoteId: quote.quoteId,
						quoteDigest: hostingQuoteDigest(quote),
						identity,
						effect: "allow",
						policyHash: "policy:1",
						evidenceRef: "gate:1",
						obligationsSatisfied: true,
					}),
				}),
			};
			if (mode !== "missing" && mode !== "unpriced")
				financialOptions.pricing = {
					modelId: "terms",
					revision: "1",
					scenario,
					bindings:
						mode === "incomplete"
							? []
							: [{ resourceId: "websocket", candidateIndex: 0 }],
				};
			if (mode === "incomplete")
				financialOptions.unpriced = {
					authorize: () => {
						throw new Error(
							"incomplete pricing must not fall back to unpriced admission",
						);
					},
				};
			if (mode === "unpriced")
				financialOptions.unpriced = {
					authorize: (input) => ({
						gate: { effect: "allow", reasons: [], events: [] },
						proof: create(IacUnpricedPolicyProofSchema, {
							requestDigest: input.requestDigest,
							inventoryHash: input.inventoryHash,
							identity: input.identity,
							policyHash: "policy:1",
							effect: "allow",
							evidenceRef: "unpriced-approval:1",
							obligationsSatisfied: true,
							observedAt: "2026-01-01T00:00:00Z",
							validUntil: end,
						}),
						scopeProof: create(IacUnpricedScopeProofSchema, {
							identity: input.identity,
							providerAccountIds: ["account-a"],
							authorityRef: "scope-authority",
							evidenceRef: "exclusive:1",
							ownershipEpoch: "epoch:1",
							observedAt: "2026-01-01T00:00:00Z",
							exclusiveUntilSettled: true,
							noSharedEntitlements: true,
							signature: "scope-signature",
						}),
					}),
				};
			const financial = createIacFinancialServices(financialOptions);
			const route = createDirectRoutePort({
				authority: routeAuthority,
				hashInventory: (plan: Parameters<typeof financial.assess>[0]) => {
					const hash = financial.assess(plan).inventoryHash;
					if (!hash) throw new Error("inventory hash missing");
					return hash;
				},
			});
			const provider = createAlchemyIacProvider({
				stack,
				stateOwnership: testStateOwnership,
				runtimeLayer: Alchemist.layer(),
				runtimeDirectory: join(directory, "runtime"),
				financial,
				route,
				resolveRoute: ({ requestId }) => ({
					requestId: requestId ?? "request-1",
					operation: {
						operationId: `sha256:${"f".repeat(64)}`,
						authorization: "host:proof",
					},
				}),
				composite: {
					proofRef: "host:source",
					environmentDigest: `sha256:${"c".repeat(64)}`,
					sourceRequirements: [
						{
							resourceId: "websocket",
							resourceType: "Rivet.DurableObject",
							bindleName: "chat",
							applicationName: "websocket",
							sourceKind: "rivet-native-websocket",
							sourcePath: "/src/chat.ts",
						},
					],
					verifyEnvironment: () => true,
					verifyPlan: ({ sourceClaims, effects: observed }) =>
						sourceClaims.length === 1 &&
						observed.some(
							(effect) => effect.type === "host-attested-runtime-effect",
						),
				},
				target: actorTarget({
					targetId: "yard",
					tenantId: "tenant-a",
					stackName: "SocketApp",

					programResourceId: "app",
					sourceDigest: `sha256:${"b".repeat(64)}`,
					inventoryEvidenceRef: "inventory:1",

					resourceId: "websocket",

					providerAccountRef: "account-a",
				}),
			});
			const program = {
				programId: "app",
				deploymentId: "d",
				resourceId: "app",
				provider: "fixture-host",
				driver: "external",
				action: "apply" as const,
				stackName: "SocketApp",
				operationGeneration: "generation-1",
			};
			const assessment = await provider.assessPricing(program);
			const ranking = rankIacTargets({
				tenantId: "tenant-a",
				workloadRef: "workload:1",
				action: scenario.action,
				at: scenario.at,
				horizon: scenario.horizon,
				candidates: [
					{
						workloadRef: "workload:1",
						inventory: assessment.inventory,
						pricing: assessment.pricing,
					},
				],
			});
			expect(ranking.budget).toMatchObject({
				evaluation: "not-evaluated",
				reservation: "not-created",
			});
			if (mode === "missing" || mode === "incomplete") {
				const code =
					mode === "missing"
						? "PRICING_MODEL_UNAVAILABLE"
						: "TARGET_PRICING_INCOMPLETE";
				expect(assessment).toMatchObject({
					quote: { ok: false, code },
					admissionPath: { kind: "unavailable" },
				});
				expect(ranking).toMatchObject({
					ranking: [],
					rejected: [{ targetId: "yard", code }],
				});
				await expect(provider.apply(program)).rejects.toMatchObject({
					code,
					admission: {
						status: "denied",
						budget: { evaluation: "unavailable", reservation: "not-created" },
					},
				});
				expect(effects).toBe(0);
				expect(authority.read(now).reservedMicros).toBe(0);
			} else if (mode === "unpriced") {
				expect(assessment).toMatchObject({
					quote: { ok: false, code: "PRICING_MODEL_UNAVAILABLE" },
					admissionPath: {
						kind: "unpriced-policy",
						budget: "bypassed-if-authorized",
					},
				});
				expect(ranking).toMatchObject({
					ranking: [],
					rejected: [{ targetId: "yard", code: "PRICING_MODEL_UNAVAILABLE" }],
				});
				const result = await provider.applyWithAdmission(program, "request-1");
				expect(result.admission).toMatchObject({
					status: "admitted",
					budget: { evaluation: "bypassed", reservation: "held" },
					reservation: { unboundedExposure: true },
				});
				expect(effects).toBe(1);
				expect(reservedAtEffect).toBe(0);
				expect(unboundedAtEffect).toBe(1);
			} else if (mode === "priced" || mode === "zero") {
				expect(assessment).toMatchObject({
					quote: { ok: true },
					admissionPath: { kind: "bounded-budget" },
				});
				expect(ranking.ranking).toMatchObject([{ targetId: "yard" }]);
				if (mode === "zero") {
					expect(ranking.ranking).toMatchObject([
						{ targetId: "yard", incrementalBilled: { decimal: "0" } },
					]);
				}
				const result = await provider.applyWithAdmission(program, "request-1");
				expect(result.admission).toMatchObject({
					status: "admitted",
					budget: { evaluation: "allowed", reservation: "held" },
				});
				expect(effects).toBe(1);
				expect(reservedAtEffect).toBe(1_500_000);
				expect(unboundedAtEffect).toBe(0);
			} else {
				expect(assessment).toMatchObject({
					quote: { ok: true },
					admissionPath: { kind: "bounded-budget" },
				});
				expect(ranking.ranking).toMatchObject([{ targetId: "yard" }]);
				await expect(
					provider.applyWithAdmission(program, "request-1"),
				).rejects.toMatchObject({
					admission: {
						status: "denied",
						budget: { evaluation: "denied", reservation: "not-created" },
					},
				});
				expect(effects).toBe(0);
				expect(authority.read(now).reservedMicros).toBe(0);
			}
		} finally {
			authority.close();
			routeAuthority.close();
			if (previous === undefined) delete process.env.ALCHEMY_HOME;
			else process.env.ALCHEMY_HOME = previous;
			rmSync(directory, { recursive: true, force: true });
		}
	},
	30_000,
);

it("rejects changed key-value grants", () => {
	const { definition, mappers } = setup();
	const declaration = definition.resources.store;
	if (!declaration) throw new Error("missing store");
	expect(() =>
		mappers.kv.validate?.({
			bindleName: "chat",
			declaration: { ...declaration, declaredAllow: ["get", "delete"] },
			requirements: definition.requirements,
			entrypoint: undefined,
			dependencyDeclarations: {},
		}),
	).toThrow("BINDLE_GRAPH_UNSUPPORTED");
});

it("rejects accessor-backed key-value declarations without invoking them", () => {
	const { definition, mappers } = setup();
	const declaration = definition.resources.store;
	if (!declaration) throw new Error("missing store");
	const getter = vi.fn(() => "store");
	const altered = { ...declaration };
	Object.defineProperty(altered, "name", { enumerable: true, get: getter });
	expect(() =>
		mappers.kv.validate?.({
			bindleName: "chat",
			declaration: altered,
			requirements: definition.requirements,
			entrypoint: undefined,
			dependencyDeclarations: {},
		}),
	).toThrow("BINDLE_GRAPH_UNSUPPORTED");
	expect(getter).not.toHaveBeenCalled();
});

it("rejects an accessor-backed shared dependency without invoking it", () => {
	const { definition, mappers } = setup();
	const websocket = definition.resources.websocket;
	const store = definition.resources.store;
	if (!websocket || !store) throw new Error("missing resource");
	const getter = vi.fn(() => store);
	const dependencyDeclarations = Object.defineProperty({}, "store", {
		enumerable: true,
		get: getter,
	});
	expect(() =>
		mappers.websocket.validate?.({
			bindleName: "chat",
			declaration: websocket,
			requirements: definition.requirements,
			entrypoint: definition.entrypoint("websocket"),
			dependencyDeclarations,
		}),
	).toThrow("BINDLE_GRAPH_UNSUPPORTED");
	expect(getter).not.toHaveBeenCalled();
});
