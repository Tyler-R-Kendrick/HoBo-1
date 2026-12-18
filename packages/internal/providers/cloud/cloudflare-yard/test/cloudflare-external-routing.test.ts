import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Providers } from "@alchemy.run/cloudflare/Providers";
import { Worker } from "@alchemy.run/cloudflare/Workers/Worker";
import { create } from "@bufbuild/protobuf";
import {
	alchemyTarget,
	createAlchemyIacProvider,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import { existingExternalConnection } from "@hobo/iac-alchemy/existing-connection";
import { inMemoryState, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Schema from "effect/Schema";
import { build } from "esbuild";
import { expect, it } from "vitest";
import {
	BudgetLedgerSnapshotSchema,
	BudgetProviderAccountSchema,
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
import { cloudflareBindleMappers } from "../src/cloudflare.js";
import { application } from "./fixtures/cloudflare-external-worker.js";
import { includedBindingCoverage } from "./included-binding-coverage.js";
import { testStateOwnership } from "./route-fixture.js";
import { createWorkerd } from "./workerd.js";

const NOW = "2026-01-02T00:00:00Z";
const END = "2026-01-31T23:59:59Z";
const program = {
	programId: "p",
	deploymentId: "d",
	resourceId: "app",
	provider: "cloudflare",
	driver: "external",
	action: "apply" as const,
	stackName: "Demo",
	operationGeneration: "generation-1",
};

it.each(["priced", "unpriced", "denied", "failed"] as const)(
	"routes the mapped Worker and external endpoint with %s pricing",
	async (mode) => {
		const isPriced = mode === "priced" || mode === "failed";
		const directory = mkdtempSync(join(tmpdir(), "hobo-cf-external-route-"));
		const previous = process.env.ALCHEMY_HOME;
		process.env.ALCHEMY_HOME = join(directory, "auth");
		const authority = createSqliteBudgetAdmissionAuthority({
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
				limitMicros: 5_000_000,
				observedAt: "2026-01-01T00:00:00Z",
				validUntil: END,
				providerAccounts: [
					create(BudgetProviderAccountSchema, {
						providerAccountId: "account-a",
						limitMicros: 5_000_000,
					}),
				],
			}),
		});
		const routeAuthority = createSqliteIacRouteAuthority({
			path: join(directory, "route.sqlite"),
			verifyOperation: () => true,
		});
		try {
			const scenario = makeScenario({
				charges: [perUnitCharge("runtime", "minute", "0.25")],
				candidate: [0, 1].map(() =>
					workload("agreement-a", [usage("minute", "4", "minute")]),
				),
			});
			const product = scenario.catalog?.products[0],
				agreement = scenario.state?.agreements[0];
			if (!product || !agreement) throw new Error("pricing fixture missing");
			product.id = "synthetic";
			product.providerId = "cloudflare";
			agreement.productId = "synthetic";
			for (const candidate of scenario.candidate)
				candidate.productRef = "synthetic";
			rehashScenario(scenario);
			const options: IacFinancialServicesOptions = {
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
						maximumMicrosExact: 2_500_000n,
						observedAt: "2026-01-01T00:00:00Z",
						validUntil: END,
						providerAccounts: [
							{ providerAccountId: "account-a", liabilityMicros: 2_500_000 },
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
			const financial = createIacFinancialServices({
				...options,
				...(isPriced
					? {
							pricing: {
								modelId: "terms",
								revision: "1",
								scenario,
								bindings: [
									{ resourceId: "catalog", candidateIndex: 0 },
									{ resourceId: "web", candidateIndex: 1 },
								],
							},
						}
					: undefined),
				...(mode === "unpriced"
					? {
							unpriced: {
								authorize: (input) => ({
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
								}),
							},
						}
					: undefined),
			});
			const route = createDirectRoutePort({
				authority: routeAuthority,
				hashInventory: (plan: Parameters<typeof financial.assess>[0]) => {
					const hash = financial.assess(plan).inventoryHash;
					if (!hash) throw new Error("inventory hash missing");
					return hash;
				},
			});
			let checks = 0,
				reconciles = 0;
			/* oxlint-disable-next-line anti-slop/no-unsafe-dictionary-type */
			let bindings: Record<string, unknown> | undefined;
			const external = existingExternalConnection("Example.Catalog", {
				timeoutMs: 3000,
				verify: () => true,
				check: Effect.sync(() => {
					checks++;
					const ledger = authority.read(NOW);
					expect(ledger.reservedMicros).toBe(isPriced ? 2_500_000 : 0);
					expect(ledger.unboundedExposureCount).toBe(isPriced ? 0 : 1);
					if (mode === "failed") throw new Error("external check failed");
				}),
			});
			/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion */
			const workerResource = Worker as never;
			/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */
			const worker = Provider.succeed<Worker>(workerResource, {
				reconcile: ({ news }) =>
					Effect.sync(() => {
						expect(checks).toBe(1);
						reconciles++;
						bindings = news.env;
						return {
							workerId: "web",
							workerName: "web",
							namespace: "test",
							logpush: false,
							url: "https://worker.example",
							urls: [],
							domain: { name: "worker.example", aliases: [], redirects: [] },
							tags: [],
							durableObjectNamespaces: {},
							accountId: "account-a",
							routes: [],
							crons: [],
						};
					}),
				delete: () => Effect.void,
			});
			const providers = Layer.merge(
				external.providers(),
				Layer.effect(Providers, Provider.collection([Worker])).pipe(
					Layer.provide(worker),
				),
			);
			const main = fileURLToPath(
				new URL("./fixtures/cloudflare-external-worker.ts", import.meta.url),
			);
			const source = {
				resourceId: "web",
				resourceType: Worker.Type,
				bindleName: "shop",
				applicationName: "web",
				sourceKind: "worker",
				sourcePath: main,
			};
			const mapped = mapBindleToAlchemy(
				application,
				{
					...cloudflareBindleMappers({
						workerModules: { web: main },
						sourceFence: {
							sourceDigest: `sha256:${"a".repeat(64)}`,
							environmentDigest: `sha256:${"b".repeat(64)}`,
							proofRef: "host:test",
							verify: () => true,
						},
					}),
					external: external.mapping,
				},
				{ assessRequirements: () => ({ status: "supported" }) },
			);
			const stack = Stack(
				"Demo",
				{ providers, state: inMemoryState() },
				mapped.pipe(Effect.map(() => ({}))),
			);
			const provider = createAlchemyIacProvider({
				stack,
				financial,
				route,
				stateOwnership: testStateOwnership,
				runtimeLayer: Alchemist.layer(),
				runtimeDirectory: join(directory, "runtime"),
				resolveRoute: ({ requestId }) => ({
					requestId: requestId ?? "request-1",
					operation: {
						operationId: `sha256:${"f".repeat(64)}`,
						authorization: "host:proof",
					},
				}),
				target: alchemyTarget({
					targetId: "yard",
					tenantId: "tenant-a",
					stackName: "Demo",
					stage: "test",
					programResourceId: "app",
					sourceDigest: `sha256:${"a".repeat(64)}`,
					inventoryEvidenceRef: "inventory:1",
					resources: ["catalog", "web"].map((resourceId) => ({
						resourceId,
						resourceType:
							resourceId === "web" ? Worker.Type : "Example.Catalog",
						providerId: "cloudflare",
						providerAccountRef: "account-a",
						productId: "synthetic",
					})),
				}),
				composite: {
					proofRef: "host:test",
					environmentDigest: `sha256:${"b".repeat(64)}`,
					sourceRequirements: [source],
					verifyEnvironment: () => true,
					bindingFinancialCoverage: includedBindingCoverage([
						["web", ["HOBO_RESOURCE_0"]],
					]),
					verifyPlan: ({ scope, effects, sourceClaims, bindingCoverage }) =>
						bindingCoverage.length === 1 &&
						scope.length === 2 &&
						effects.length === 1 &&
						effects[0]?.kind === "expression" &&
						effects[0].type === "ApplyExpr" &&
						effects[0].fingerprint ===
							"sha256:754682fda93b2a93d011212ab2e0746c262aa9e5de35f5d41f9dc4a073f4d7bb" &&
						sourceClaims.length === 1,
				},
			});
			const assessment = await provider.assessPricing(program);
			if (mode === "denied") {
				await expect(provider.apply(program)).rejects.toMatchObject({
					code: "PRICING_MODEL_UNAVAILABLE",
				});
				expect(checks).toBe(0);
				expect(reconciles).toBe(0);
				expect(authority.read(NOW).reservedMicros).toBe(0);
				return;
			}
			let selected: Parameters<typeof provider.applyWithAdmission>[2];
			if (isPriced) {
				if (
					assessment.pricing.state.case !== "model" ||
					!assessment.pricing.state.value.scenario
				)
					throw new Error("pricing missing");
				const { action, at, horizon } = assessment.pricing.state.value.scenario;
				const ranking = rankIacTargets({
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
				});
				const chosen = ranking.ranking[0];
				if (!chosen) throw new Error("ranking missing");
				selected = {
					kind: "priced",
					targetId: chosen.targetId,
					inventoryHash: chosen.inventoryHash,
					modelHash: chosen.modelHash,
					quoteHash: chosen.quoteHash,
				};
			}
			if (mode === "failed") {
				await expect(
					provider.applyWithAdmission(program, "request-1", selected),
				).rejects.toMatchObject({ code: "APPLY_OUTCOME_UNKNOWN" });
				expect(checks).toBe(1);
				expect(reconciles).toBe(0);
				expect(authority.read(NOW).reservedMicros).toBe(2_500_000);
				return;
			}
			const result = await provider.applyWithAdmission(
				program,
				"request-1",
				selected,
			);
			expect(result.admission).toMatchObject({
				status: "admitted",
				budget: {
					evaluation: mode === "priced" ? "allowed" : "bypassed",
					reservation: "held",
				},
			});
			expect(reconciles).toBe(1);
			const bundle = await build({
				entryPoints: [main],
				bundle: true,
				write: false,
				format: "esm",
				platform: "browser",
				external: ["node:*"],
			});
			const sourceCode = bundle.outputFiles[0]?.text;
			if (!sourceCode || !bindings) throw new Error("missing Worker inputs");
			const simulator = createWorkerd({
				compatibilityDate: "2026-01-01",
				compatibilityFlags: ["nodejs_compat"],
				modules: [{ type: "ESModule", path: "app.mjs", contents: sourceCode }],
				bindings: Schema.decodeUnknownSync(
					Schema.Record(Schema.String, Schema.MutableJson),
				)(bindings),
			});
			try {
				const response = await simulator.dispatchFetch(
					"https://worker.example/",
				);
				expect(await response.json()).toEqual({
					api: "https://catalog.example/v1",
				});
			} finally {
				await simulator.dispose();
			}
		} finally {
			authority.close();
			routeAuthority.close();
			if (previous === undefined) delete process.env.ALCHEMY_HOME;
			else process.env.ALCHEMY_HOME = previous;
			rmSync(directory, { recursive: true, force: true });
		}
	},
	120_000,
);
