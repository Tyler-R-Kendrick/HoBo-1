import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DurableObjectResource, Providers } from "@alchemy.run/rivet";
import { create } from "@bufbuild/protobuf";
import { DURABLE_QUEUE_MAX_LIMITS } from "@hobo/core";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy/bindle";
import {
	createAlchemyIacProvider,
	type IacProgram,
} from "@hobo/iac-alchemy/provider";
import { inMemoryState, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { setup } from "rivetkit";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import {
	BudgetLedgerSnapshotSchema,
	BudgetProviderAccountSchema,
	createIacFinancialServices,
	createSqliteBudgetAdmissionAuthority,
	HostingPolicyProofSchema,
	hostingQuoteDigest,
	type IacFinancialServicesOptions,
	IacTargetLiabilityEvidenceSchema,
	type IacUnpricedAuthorizationInput,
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
	createRivetDurableQueueActor,
	createRivetDurableQueueMapper,
} from "../src/index.js";
import { testStateOwnership } from "./route-fixture.js";
import { actorTarget } from "./support/preview-fixture.js";

type MutableFinancialOptions = {
	-readonly [K in keyof IacFinancialServicesOptions]: IacFinancialServicesOptions[K];
};

const NOW = "2026-01-02T00:00:00Z";
const END = "2026-01-31T23:59:59Z";
const DIGEST = `sha256:${"a".repeat(64)}`;
const program: IacProgram = {
	programId: "queue",
	deploymentId: "deployment-a",
	resourceId: "queue",
	provider: "fixture-host",
	driver: "external",
	action: "apply",
	stackName: "Queue",
	operationGeneration: "generation-1",
};

it.each([
	"priced",
	"zero",
	"zero-liability",
	"unpriced",
	"missing",
	"incomplete",
] as const)(
	"routes a Rivet queue with %s pricing",
	async (mode) => {
		const zeroQuote = mode === "zero" || mode === "zero-liability";
		const completeModel = mode === "priced" || zeroQuote;
		const directory = mkdtempSync(join(tmpdir(), "hobo-rivet-queue-budget-"));
		const previousHome = process.env.ALCHEMY_HOME;
		const previousTelemetry = process.env.ALCHEMY_TELEMETRY_DISABLED;
		process.env.ALCHEMY_HOME = join(directory, "auth");
		process.env.ALCHEMY_TELEMETRY_DISABLED = "1";
		const binding = createRivetDurableQueueActor({
			actorName: "jobs",
			queueKey: "jobs",
			semanticDigest: DIGEST,
			allow: ["enqueue", "dequeue"],
			limits: DURABLE_QUEUE_MAX_LIMITS,
			now: () => 1000,
			maxInFlight: 2,
			timeoutMs: 1000,
			authorize: () => true,
		});
		const registry = setup({ use: { jobs: binding.actor }, noWelcome: true });
		const source = {
			main: "/src/queue-main.ts",
			resourceName: "jobs",
			bindleName: "jobs-app",
			sourceDigest: DIGEST,
			sourceFence: {
				sourceDigest: DIGEST,
				environmentDigest: binding.semanticDigest,
				proofRef: "host:queue-source",
				verify: () => true,
			},
			poolDigest: `sha256:${"b".repeat(64)}`,
			isolationDigest: `sha256:${"c".repeat(64)}`,
			poolHost: {
				deployExternal: () => Effect.void,
				deployDockerfile: () => Effect.void,
				deployCrate: () => Effect.void,
			},
			registry,
			binding,
			verifySource: () => true,
		};
		const authorityOptions: Parameters<
			typeof createSqliteBudgetAdmissionAuthority
		>[0] = {
			path: join(directory, "budget.sqlite"),
			now: () => NOW,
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
				limitMicros: 3_000_000,
				observedAt: "2026-01-01T00:00:00Z",
				validUntil: END,
				providerAccounts: [
					create(BudgetProviderAccountSchema, {
						providerAccountId: "account-a",
						limitMicros: 3_000_000,
					}),
				],
			}),
		};
		const authority = createSqliteBudgetAdmissionAuthority(authorityOptions);
		const routeAuthority = createSqliteIacRouteAuthority({
			path: join(directory, "route.sqlite"),
			verifyOperation: () => true,
		});
		let effects = 0;
		let exposureAtEffect:
			| { reservedMicros: number; unbounded: number }
			| undefined;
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
								const snapshot = authority.read(NOW);
								exposureAtEffect = {
									reservedMicros: snapshot.reservedMicros,
									unbounded: snapshot.unboundedExposureCount,
								};
								return {
									name: "jobs",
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
				"Queue",
				{ providers, state: inMemoryState() },
				mapBindleToAlchemy(
					bindle("jobs-app", (b) => ({
						jobs: b.queue().allow("enqueue", "dequeue"),
					})),
					{ queue: createRivetDurableQueueMapper(source) },
					{ assessRequirements: () => ({ status: "supported" }) },
				).pipe(Effect.map(() => ({}))),
			);
			const scenario = makeScenario({
				charges: [perUnitCharge("runtime", "minute", zeroQuote ? "0" : "0.25")],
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
			const authorizeUnpriced = (input: IacUnpricedAuthorizationInput) => ({
				gate: { effect: "allow" as const, reasons: [], events: [] },
				proof: create(IacUnpricedPolicyProofSchema, {
					requestDigest: input.requestDigest,
					inventoryHash: input.inventoryHash,
					identity: input.identity,
					policyHash: "policy:1",
					effect: "allow",
					evidenceRef: "unpriced-approval:1",
					obligationsSatisfied: true,
					observedAt: "2026-01-01T00:00:00Z",
					validUntil: END,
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
			});
			const options: MutableFinancialOptions = {
				authority,
				now: () => NOW,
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
						maximumMicrosExact: mode === "zero-liability" ? 0n : 1_500_000n,
						observedAt: "2026-01-01T00:00:00Z",
						validUntil: END,
						providerAccounts: [
							{
								providerAccountId: "account-a",
								liabilityMicros: mode === "zero-liability" ? 0 : 1_500_000,
							},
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
			if (mode === "unpriced" || mode === "incomplete" || zeroQuote)
				options.unpriced = { authorize: authorizeUnpriced };
			if (completeModel || mode === "incomplete")
				options.pricing = {
					modelId: "terms",
					revision: "1",
					scenario,
					bindings:
						mode === "incomplete"
							? []
							: [{ resourceId: "jobs", candidateIndex: 0 }],
				};
			const financial = createIacFinancialServices(options);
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
				target: actorTarget({
					targetId: "yard-a",
					tenantId: "tenant-a",
					stackName: "Queue",

					programResourceId: "queue",
					sourceDigest: DIGEST,
					inventoryEvidenceRef: "inventory:1",

					resourceId: "jobs",

					providerAccountRef: "account-a",
				}),
				composite: {
					proofRef: "host:queue-source",
					environmentDigest: binding.semanticDigest,
					sourceRequirements: [
						{
							resourceId: "jobs",
							resourceType: "Rivet.DurableObject",
							bindleName: "jobs-app",
							applicationName: "jobs",
							sourceKind: "rivet-wit-queue",
							sourcePath: source.main,
						},
					],
					verifyEnvironment: () => true,
					verifyPlan: ({ sourceClaims }) =>
						sourceClaims.length === 1 &&
						sourceClaims[0]?.sourceKind === "rivet-wit-queue",
				},
				route,
				resolveRoute: ({ requestId }) => ({
					requestId: requestId ?? "request-1",
					operation: {
						operationId: `sha256:${"f".repeat(64)}`,
						authorization: "host:proof",
					},
				}),
				financial,
			});
			const assessment = await provider.assessPricing(program);
			expect(assessment.providerCoverage.providers).toMatchObject([
				{
					providerId: "fixture-host",
					status:
						mode === "incomplete"
							? "incomplete"
							: mode === "missing" || mode === "unpriced"
								? "unavailable"
								: "quoted",
				},
			]);
			if (completeModel)
				expect(assessment.providerCoverage.providers[0]).toMatchObject({
					model: {
						source: "developer-supplied",
						modelId: "terms",
						revision: "1",
					},
				});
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
			if (completeModel) {
				expect(ranking).toMatchObject({
					coverage: "complete",
					ranking: [{ targetId: "yard-a" }],
					budget: { evaluation: "not-evaluated", reservation: "not-created" },
				});
				const selected = ranking.ranking[0];
				if (!selected) throw new Error("ranking missing");
				if (zeroQuote) expect(selected.incrementalBilled.decimal).toBe("0");
				const { targetId, inventoryHash, modelHash, quoteHash } = selected;
				const result = await provider.applyWithAdmission(program, "request-1", {
					kind: "priced",
					targetId,
					inventoryHash,
					modelHash,
					quoteHash,
				});
				expect(result.admission).toMatchObject({
					status: "admitted",
					budget: { evaluation: "allowed", reservation: "held" },
				});
				expect(exposureAtEffect).toEqual({
					reservedMicros: mode === "zero-liability" ? 0 : 1_500_000,
					unbounded: 0,
				});
				expect(effects).toBe(1);
			} else {
				expect(ranking).toMatchObject({
					ranking: [],
					rejected: [
						{
							targetId: "yard-a",
							code:
								mode === "incomplete"
									? "TARGET_PRICING_INCOMPLETE"
									: "PRICING_MODEL_UNAVAILABLE",
						},
					],
				});
				if (mode === "unpriced") {
					const result = await provider.applyWithAdmission(
						program,
						"request-1",
					);
					expect(result.admission).toMatchObject({
						status: "admitted",
						budget: { evaluation: "bypassed", reservation: "held" },
						reservation: { unboundedExposure: true },
					});
					expect(exposureAtEffect).toEqual({ reservedMicros: 0, unbounded: 1 });
					expect(effects).toBe(1);
					const reopened =
						createSqliteBudgetAdmissionAuthority(authorityOptions);
					try {
						expect(reopened.read(NOW).unboundedExposureCount).toBe(1);
					} finally {
						reopened.close();
					}
				} else {
					await expect(provider.apply(program)).rejects.toMatchObject({
						code:
							mode === "incomplete"
								? "TARGET_PRICING_INCOMPLETE"
								: "PRICING_MODEL_UNAVAILABLE",
						admission: {
							status: "denied",
							budget: { evaluation: "unavailable", reservation: "not-created" },
						},
					});
					expect(effects).toBe(0);
					expect(authority.read(NOW).reservedMicros).toBe(0);
				}
			}
		} finally {
			authority.close();
			routeAuthority.close();
			if (previousHome === undefined) delete process.env.ALCHEMY_HOME;
			else process.env.ALCHEMY_HOME = previousHome;
			if (previousTelemetry === undefined)
				delete process.env.ALCHEMY_TELEMETRY_DISABLED;
			else process.env.ALCHEMY_TELEMETRY_DISABLED = previousTelemetry;
			rmSync(directory, { recursive: true, force: true });
		}
	},
	30_000,
);
