import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DurableObjectResource, Providers } from "@alchemy.run/rivet";
import { create } from "@bufbuild/protobuf";
import { DURABLE_QUEUE_MAX_LIMITS, type DurableQueue } from "@hobo/core";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy/bindle";
import { createAlchemyIacProvider } from "@hobo/iac-alchemy/provider";
import { createDurableQueueWitHost } from "@hobo/runtime-core/durable-queue-host";
import { createRivetDurableQueueActor } from "@hobo/runtime-rivet";
import { inMemoryState, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { setup } from "rivetkit";
import { expect, test } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { CATALOG } from "../../../../core/bindles/src/catalog.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import {
	BudgetLedgerSnapshotSchema,
	HostingPolicyProofSchema,
	IacTargetLiabilityEvidenceSchema,
	IacUnpricedPolicyProofSchema,
	IacUnpricedScopeProofSchema,
} from "../../../../economics/broker/src/_generated/yard_placement_pb.js";
import { hostingQuoteDigest } from "../../../../economics/broker/src/budget-authority.js";
import { createSqliteBudgetAdmissionAuthority } from "../../../../economics/broker/src/budget-sqlite.js";
import {
	createIacFinancialServices,
	type IacFinancialServicesOptions,
} from "../../../../economics/broker/src/iac-financial-services.js";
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
import { describeRivetPrimitiveSupport } from "../src/rivet-catalog.js";
import { createRivetHttpWitQueueApplication } from "../src/rivet-http-wit-queue.js";
import { createRivetHttpWitQueueMappers } from "../src/rivet-http-wit-queue-mapper.js";
import { testStateOwnership } from "./route-fixture.js";
import { actorTarget } from "./support/preview-fixture.js";

const digest = (value: string) => `sha256:${value.repeat(64)}`;
function fixture() {
	let valid = true;
	const queue = createRivetDurableQueueActor({
		actorName: "jobs",
		queueKey: "jobs",
		semanticDigest: digest("d"),
		allow: ["enqueue"],
		limits: DURABLE_QUEUE_MAX_LIMITS,
		now: () => 1000,
		maxInFlight: 2,
		timeoutMs: 1000,
		authorize: () => true,
	});
	const port: DurableQueue = {
		limits: async () => ({ status: "available", value: queue.limits }),
		enqueue: async (input) => ({
			status: "committed",
			value: { messageId: "m1", idempotencyKey: input.message.idempotencyKey },
		}),
		dequeue: async () => ({ status: "committed", value: [] }),
		complete: async () => ({ status: "rejected", code: "lease-lost" }),
		release: async () => ({ status: "rejected", code: "lease-lost" }),
		extendLease: async () => ({ status: "rejected", code: "lease-lost" }),
	};
	const transport = createDurableQueueWitHost(port, {
		limits: queue.limits,
		now: () => 1000,
		maxInFlight: 2,
		timeoutMs: 1000,
		authorize: () => true,
	});
	const application = createRivetHttpWitQueueApplication({
		actorName: "web",
		queue,
		transport,
		verifyScope: () => valid,
		authorizeHttp: () => true,
		authorizeQueue: () => true,
		now: () => 1000,
		maxInFlight: 2,
		timeoutMs: 1000,
		application: () => async () => new Response("ok"),
	});
	const registry = setup({
		use: { web: application.http.actor, jobs: queue.actor },
		noWelcome: true,
	});
	const calls: string[] = [];
	const options = {
		bindleName: "queue-app",
		application,
		source: {
			main: "/src/app-main.ts",
			resourceName: "web",
			kind: "web" as const,
			actorName: "web",
			sourceDigest: digest("a"),
			sourceFence: {
				sourceDigest: digest("a"),
				environmentDigest: queue.semanticDigest,
				proofRef: "host:source",
				verify: () => valid,
			},
			registry,
			binding: application.http,
			verifySource: () => valid,
		},
		poolDigest: digest("b"),
		isolationDigest: digest("c"),
		poolHost: {
			deployExternal: ({ main }: { main: string }) =>
				Effect.sync(() => {
					calls.push(main);
				}),
			deployDockerfile: () => Effect.void,
			deployCrate: () => Effect.void,
		},
		verifyPool: () => valid,
	};
	const definition = bindle("queue-app", (b) => {
		const jobs = b.queue().allow("enqueue");
		return {
			jobs,
			web: b
				.web(application.http.entrypoint)
				.with(sessionReplay({ enabled: false }))
				.dependsOn(jobs),
		};
	});
	return {
		application,
		queue,
		registry,
		calls,
		options,
		definition,
		revoke: () => {
			valid = false;
		},
	};
}

test.each(["unpriced-denied", "priced", "unpriced-authorized"] as const)(
	"financial handling for a shared Alchemy DurableObject: %s",
	async (mode) => {
		const f = fixture();
		const mappers = createRivetHttpWitQueueMappers(f.options);
		let mutations = 0;
		const reservedAtMutation: number[] = [];
		const unboundedAtMutation: number[] = [];
		const providers = Layer.effect(
			Providers,
			Provider.collection([DurableObjectResource]),
		).pipe(
			Layer.provide(
				Provider.succeed(DurableObjectResource, {
					reconcile: () =>
						Effect.sync(() => {
							mutations++;
							reservedAtMutation.push(authority.read(now).reservedMicros);
							unboundedAtMutation.push(
								authority.read(now).unboundedExposureCount,
							);
							return {
								name: "web",
								pool: "pool",
								endpoint: "https://rivet.test",
								namespace: "test",
								token: undefined,
							};
						}),
					delete: () => Effect.void,
				}),
			),
		);
		const stack = Stack(
			"QueueApp",
			{ providers, state: inMemoryState() },
			mapBindleToAlchemy(f.definition, mappers, {
				assessRequirements: () => ({ status: "supported" }),
			}).pipe(Effect.map(() => ({}))),
		);
		const directory = mkdtempSync(join(tmpdir(), "hobo-rivet-queue-app-"));
		const previous = process.env.ALCHEMY_HOME;
		process.env.ALCHEMY_HOME = join(directory, "auth");
		const now = "2026-01-02T00:00:00Z";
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
					tenantId: "tenant",
					budgetId: "hosting",
					periodId: "2026-01",
					policyRevision: "r1",
				},
				limitMicros: 3_000_000,
				observedAt: "2026-01-01T00:00:00Z",
				validUntil: "2026-01-31T23:59:59Z",
				providerAccounts: [
					{ providerAccountId: "account", limitMicros: 3_000_000 },
				],
			}),
		});
		const scenario = makeScenario({
			charges: [perUnitCharge("runtime", "minute", "0.25")],
			candidate: [workload("agreement-a", [usage("minute", "4", "minute")])],
		});
		const agreement = scenario.state?.agreements[0];
		const product = scenario.catalog?.products[0];
		const candidate = scenario.candidate[0];
		if (!scenario.state || !agreement || !product || !candidate)
			throw new Error("missing pricing fixture");
		scenario.state.tenantId = "tenant";
		agreement.tenantId = "tenant";
		agreement.providerAccountRef = "account";
		agreement.productId = "actor";
		product.id = "actor";
		product.providerId = "fixture-host";
		candidate.productRef = "actor";
		rehashScenario(scenario);
		const financialOptions: IacFinancialServicesOptions = {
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
					validUntil: "2026-01-31T23:59:59Z",
					providerAccounts: [
						{ providerAccountId: "account", liabilityMicros: 1_500_000 },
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
		if (mode === "unpriced-authorized") {
			Object.assign(financialOptions, {
				unpriced: {
					authorize: (
						input: import("../../../../economics/broker/src/iac-unpriced.js").IacUnpricedAuthorizationInput,
					) => ({
						gate: { effect: "allow" as const, reasons: [], events: [] },
						proof: create(IacUnpricedPolicyProofSchema, {
							requestDigest: input.requestDigest,
							inventoryHash: input.inventoryHash,
							identity: input.identity,
							policyHash: "policy:1",
							effect: "allow",
							evidenceRef: "unpriced:1",
							obligationsSatisfied: true,
							observedAt: "2026-01-01T00:00:00Z",
							validUntil: "2026-01-31T23:59:59Z",
						}),
						scopeProof: create(IacUnpricedScopeProofSchema, {
							identity: input.identity,
							providerAccountIds: ["account"],
							authorityRef: "scope-authority",
							evidenceRef: "exclusive:1",
							ownershipEpoch: "epoch:1",
							observedAt: "2026-01-01T00:00:00Z",
							exclusiveUntilSettled: true,
							noSharedEntitlements: true,
							signature: "scope-signature",
						}),
					}),
				},
			});
		}
		if (mode === "priced") {
			Object.assign(financialOptions, {
				pricing: {
					modelId: "rivet-terms",
					revision: "1",
					scenario,
					bindings: [{ resourceId: "web", candidateIndex: 0 }],
				},
			});
		}
		const financial = createIacFinancialServices(financialOptions);
		const routeAuthority = createSqliteIacRouteAuthority({
			path: join(directory, "route.sqlite"),
			verifyOperation: () => true,
		});
		const route = createDirectRoutePort({
			authority: routeAuthority,
			hashInventory: (plan: Parameters<typeof financial.assess>[0]) => {
				const hash = financial.assess(plan).inventoryHash;
				if (!hash) throw new Error("inventory hash missing");
				return hash;
			},
		});
		try {
			const provider = createAlchemyIacProvider({
				stateOwnership: testStateOwnership,
				stack,
				runtimeLayer: Alchemist.layer(),
				runtimeDirectory: directory,
				composite: {
					proofRef: "host:source",
					environmentDigest: f.queue.semanticDigest,
					sourceRequirements: [
						{
							resourceId: "web",
							resourceType: "Rivet.DurableObject",
							bindleName: "queue-app",
							applicationName: "web",
							sourceKind: "rivet-http",
							sourcePath: f.options.source.main,
						},
					],
					verifyEnvironment: () => true,
					verifyPlan: ({ sourceClaims }) =>
						sourceClaims.length === 1 &&
						sourceClaims[0]?.sourcePath === f.options.source.main,
				},
				target: actorTarget({
					targetId: "yard",
					tenantId: "tenant",
					stackName: "QueueApp",

					programResourceId: "app",
					sourceDigest: digest("a"),
					inventoryEvidenceRef: "inventory:1",

					resourceId: "web",

					providerAccountRef: "account",
				}),
				financial,
				route,
				resolveRoute: ({ requestId }) => ({
					requestId: requestId ?? "request-1",
					operation: { operationId: digest("f"), authorization: "host:proof" },
				}),
			});
			const program = {
				programId: "app",
				deploymentId: "d",
				resourceId: "app",
				provider: "fixture-host",
				driver: "external",
				action: "apply" as const,
				stackName: "QueueApp",
				operationGeneration: "generation-1",
			};
			const result = await provider.preview(program);
			expect(result.changes).toBe(1);
			const assessment = await provider.assessPricing(program);
			expect(assessment.inventory.resources).toHaveLength(1);
			expect(assessment.inventory.resources[0]).toMatchObject({
				resourceId: "web",
				providerId: "fixture-host",
				productId: "actor",
			});
			if (mode === "priced") {
				expect(assessment).toMatchObject({
					pricing: { state: { case: "model" } },
					quote: { ok: true },
				});
				if (
					assessment.pricing.state.case !== "model" ||
					!assessment.pricing.state.value.scenario
				)
					throw new Error("pricing missing");
				const { action, at, horizon } = assessment.pricing.state.value.scenario;
				const ranking = rankIacTargets({
					tenantId: "tenant",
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
				});
				expect(ranking.ranking).toHaveLength(1);
				const selected = ranking.ranking[0];
				if (!selected) throw new Error("ranking missing");
				expect(selected.targetId).toBe("yard");
				const { targetId, inventoryHash, modelHash, quoteHash } = selected;
				const applied = await provider.applyWithAdmission(
					program,
					"request-1",
					{
						kind: "priced",
						targetId,
						inventoryHash,
						modelHash,
						quoteHash,
					},
				);
				expect(applied.admission).toMatchObject({
					status: "admitted",
					budget: { evaluation: "allowed", reservation: "held" },
				});
				expect(mutations).toBe(1);
				expect(reservedAtMutation).toEqual([1_500_000]);
			} else {
				expect(assessment).toMatchObject({
					pricing: { state: { case: "unavailable" } },
					budget: { evaluation: "not-evaluated", reservation: "not-created" },
				});
				if (mode === "unpriced-denied") {
					await expect(provider.apply(program)).rejects.toMatchObject({
						code: "PRICING_MODEL_UNAVAILABLE",
					});
					expect(authority.read(now).unboundedExposureCount).toBe(0);
					expect(mutations).toBe(0);
				} else {
					const applied = await provider.applyWithAdmission(
						program,
						"request-1",
					);
					expect(applied.admission).toMatchObject({
						status: "admitted",
						budget: { evaluation: "bypassed", reservation: "held" },
					});
					expect(mutations).toBe(1);
					expect(unboundedAtMutation).toEqual([1]);
				}
			}
			expect(f.calls.length).toBeGreaterThan(0);
			expect(f.calls.every((call) => call === f.options.source.main)).toBe(
				true,
			);
		} finally {
			authority.close();
			routeAuthority.close();
			if (previous === undefined) delete process.env.ALCHEMY_HOME;
			else process.env.ALCHEMY_HOME = previous;
			rmSync(directory, { recursive: true, force: true });
		}
	},
);

test("capability reporting reflects the selected WIT queue mapper", () => {
	const f = fixture();
	const withoutQueue = describeRivetPrimitiveSupport(CATALOG, {});
	expect(withoutQueue.find((row) => row.kind === "queue")).toMatchObject({
		status: "unsupported",
		reason:
			"No verified Rivet byte-and-attribute WIT queue mapper was supplied. Use createRivetDurableQueueMapper or createRivetHttpWitQueueMappers from @hobo-labs/platform-sdk/provisioning/alchemy/rivet (workspace: @hobo/iac-alchemy-rivet).",
	});
	const withQueue = describeRivetPrimitiveSupport(
		CATALOG,
		createRivetHttpWitQueueMappers(f.options),
	);
	expect(withQueue.find((row) => row.kind === "queue")).toMatchObject({
		status: "partial",
		supportedOperations: ["enqueue"],
		unsupportedOperations: ["dequeue"],
		limitations: [
			"The queue shares the application's verified pool; host fencing, storage bounds and pricing coverage are required.",
		],
	});
});

test("the mapper rejects changed grants, graph, registry and revoked scope", () => {
	const f = fixture();
	const mappers = createRivetHttpWitQueueMappers(f.options);
	const wrong = bindle("queue-app", (b) => {
		const jobs = b.queue().allow("enqueue", "dequeue");
		return {
			jobs,
			web: b
				.web(f.application.http.entrypoint)
				.with(sessionReplay({ enabled: false }))
				.dependsOn(jobs),
		};
	});
	expect(() =>
		mapBindleToAlchemy(wrong, mappers, {
			assessRequirements: () => ({ status: "supported" }),
		}),
	).toThrow("PRIMITIVE_UNSUPPORTED");
	const noEdge = bindle("queue-app", (b) => ({
		jobs: b.queue().allow("enqueue"),
		web: b
			.web(f.application.http.entrypoint)
			.with(sessionReplay({ enabled: false })),
	}));
	expect(() =>
		mapBindleToAlchemy(noEdge, mappers, {
			assessRequirements: () => ({ status: "supported" }),
		}),
	).toThrow("BINDLE_GRAPH_UNSUPPORTED");
	const other = setup({
		use: {
			web: f.application.http.actor,
			jobs: f.queue.actor,
			extra: f.queue.actor,
		},
		noWelcome: true,
	});
	expect(() =>
		createRivetHttpWitQueueMappers({
			...f.options,
			source: { ...f.options.source, registry: other },
		}),
	).toThrow();
	f.revoke();
	expect(() =>
		mapBindleToAlchemy(f.definition, mappers, {
			assessRequirements: () => ({ status: "supported" }),
		}),
	).toThrow();
});

test("direct mapper calls cannot bypass queue and application dependency validation", () => {
	const f = fixture();
	const mappers = createRivetHttpWitQueueMappers(f.options);
	const queue = {
		bindleName: "queue-app",
		declaration: {
			kind: "queue",
			name: "jobs",
			stableId: "queue:jobs",
			declaredAllow: ["enqueue"],
			dependsOn: [],
			annotations: [],
		},
		requirements: {},
		entrypoint: undefined,
		dependencyDeclarations: {},
	};
	expect(() =>
		mappers.queue?.validate?.({
			...queue,
			declaration: {
				...queue.declaration,
				declaredAllow: ["enqueue", "enqueue"],
			},
		}),
	).toThrow("BINDLE_GRAPH_UNSUPPORTED");
	expect(() =>
		mappers.queue?.build({
			...queue,
			dependencies: { unexpected: Object.create(null) },
			bindingDependencies: {},
		}),
	).toThrow("BINDLE_GRAPH_UNSUPPORTED");
	const web = f.definition.resources.web;
	if (!web) throw new Error("missing web declaration");
	expect(() =>
		mappers.web?.validate?.({
			bindleName: "queue-app",
			declaration: web,
			entrypoint: f.application.http.entrypoint,
			requirements: {},
			dependencyDeclarations: {},
		}),
	).toThrow("BINDLE_GRAPH_UNSUPPORTED");
});
