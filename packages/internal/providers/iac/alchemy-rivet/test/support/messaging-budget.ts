import { join } from "node:path";

import { create } from "@bufbuild/protobuf";

import {
	alchemyTarget,
	createAlchemyIacProvider,
} from "@hobo/iac-alchemy/provider";

import * as Alchemist from "alchemy/Alchemist";

import {
	BudgetLedgerSnapshotSchema,
	BudgetProviderAccountSchema,
	createIacFinancialServices,
	createSqliteBudgetAdmissionAuthority,
	HostingPolicyProofSchema,
	hostingQuoteDigest,
	IacTargetLiabilityEvidenceSchema,
} from "../../../../../economics/broker/src/index.js";
import { createDirectRoutePort } from "../../../../../economics/dispatcher/src/iac-route.js";
import { createSqliteIacRouteAuthority } from "../../../../../economics/dispatcher/src/iac-route-sqlite.js";
import { rankIacTargets } from "../../../../../economics/dispatcher/src/iac-target-routing.js";
import {
	makeScenario,
	perUnitCharge,
	rehashScenario,
	usage,
	workload,
} from "../../../../../economics/pricing/test/fixtures.js";

import { testStateOwnership } from "../route-fixture.js";

export function messagingBudget(
	stack: Parameters<typeof createAlchemyIacProvider>[0]["stack"],
	main: string,
	sourceDigest: string,
) {
	const now = "2026-01-02T00:00:00Z";
	const validUntil = "2026-01-31T23:59:59Z";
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
	product.providerId = "fixture-host";
	agreement.productId = "actor";
	candidate.productRef = "actor";
	rehashScenario(scenario);
	const budgetAuthority = createSqliteBudgetAdmissionAuthority({
		path: join(process.cwd(), "budget.sqlite"),
		now: () => now,
		iacPricedSettlementTrust: { verify: () => false },
		snapshot: create(BudgetLedgerSnapshotSchema, {
			identity: {
				tenantId: "tenant-a",
				budgetId: "hosting",
				periodId: "2026-01",
				policyRevision: "r1",
			},
			limitMicros: 3_000_000,
			observedAt: "2026-01-01T00:00:00Z",
			validUntil,
			providerAccounts: [
				create(BudgetProviderAccountSchema, {
					providerAccountId: "account-a",
					limitMicros: 3_000_000,
				}),
			],
		}),
	});
	let routeAuthority:
		| ReturnType<typeof createSqliteIacRouteAuthority>
		| undefined;
	try {
		routeAuthority = createSqliteIacRouteAuthority({
			path: join(process.cwd(), "route.sqlite"),
			verifyOperation: () => true,
		});
		const financial = createIacFinancialServices({
			authority: budgetAuthority,
			now: () => now,
			pricing: {
				modelId: "terms",
				revision: "1",
				scenario,
				bindings: [{ resourceId: "web", candidateIndex: 0 }],
			},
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
					validUntil,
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
		});
		const route = createDirectRoutePort<Parameters<typeof financial.assess>[0]>(
			{
				authority: routeAuthority,
				hashInventory: (plan) => {
					const hash = financial.assess(plan).inventoryHash;
					if (!hash) throw new Error("inventory hash missing");
					return hash;
				},
			},
		);
		process.env.ALCHEMY_HOME = join(process.cwd(), "auth");
		const provider = createAlchemyIacProvider({
			stateOwnership: testStateOwnership,
			stack,
			runtimeLayer: Alchemist.layer(),
			runtimeDirectory: process.cwd(),
			composite: {
				proofRef: "host:source",
				environmentDigest: `sha256:${"d".repeat(64)}`,
				sourceRequirements: [
					{
						resourceId: "web",
						resourceType: "Rivet.DurableObject",
						bindleName: "shop",
						applicationName: "web",
						sourceKind: "rivet-http",
						sourcePath: main,
					},
				],
				verifyEnvironment: () => true,
				verifyPlan: ({ sourceClaims }) =>
					sourceClaims.length === 1 && sourceClaims[0]?.sourcePath === main,
			},
			target: alchemyTarget({
				targetId: "yard",
				tenantId: "tenant-a",
				stackName: "Topic",
				stage: "test",
				programResourceId: "topic",
				sourceDigest,
				inventoryEvidenceRef: "inventory:1",
				resources: [
					{
						resourceId: "web",
						resourceType: "Rivet.DurableObject",
						providerId: "fixture-host",
						providerAccountRef: "account-a",
						productId: "actor",
					},
				],
			}),
			financial,
			route,
			resolveRoute: ({ requestId }) => ({
				requestId: requestId ?? "request-1",
				operation: {
					operationId: `sha256:${"f".repeat(64)}`,
					authorization: "host:proof",
				},
			}),
		});
		const program = {
			programId: "topic",
			deploymentId: "d",
			resourceId: "topic",
			provider: "fixture-host",
			driver: "external",
			action: "apply",
			stackName: "Topic",
			operationGeneration: "generation-1",
		} as const;

		async function admit(reconciliations: () => number) {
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
			const selected = ranking.ranking[0];
			if (
				ranking.coverage !== "complete" ||
				ranking.ranking.length !== 1 ||
				selected?.targetId !== "yard" ||
				selected.source !== "developer-supplied" ||
				selected.incrementalBilled.decimal !== "1" ||
				ranking.budget.evaluation !== "not-evaluated" ||
				ranking.budget.reservation !== "not-created" ||
				reconciliations() !== 0
			)
				throw new Error(
					"priced routing did not select the Rivet target before admission",
				);
			const { targetId, inventoryHash, modelHash, quoteHash } = selected;
			const outcome = await provider.applyWithAdmission(program, "request-1", {
				kind: "priced",
				targetId,
				inventoryHash,
				modelHash,
				quoteHash,
			});

			return outcome;
		}
		return {
			budgetAuthority,
			routeAuthority,
			preview: () => provider.preview(program),
			admit,
		};
	} catch (error) {
		routeAuthority?.close();
		budgetAuthority.close();
		throw error;
	}
}
