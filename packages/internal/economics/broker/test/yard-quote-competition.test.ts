import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { create, fromBinary, toBinary, toJsonString } from "@bufbuild/protobuf";
import { expect, it } from "vitest";
import { YardPlacementReceiptSchema } from "../src/_generated/yard_placement_pb.js";
import {
	BudgetLedgerSnapshotSchema,
	buildDeploymentRequestFromParts,
	contentHashOf,
	createLocalHostCatalog,
	createSqliteBudgetAdmissionAuthority,
	HostingPolicyProofSchema,
	HostingQuoteSchema,
	LOCAL_HOST_PROVIDER_ID,
	localYardInstance,
	prepareYardHostingWorkCandidates,
	resolveBindleDeployment,
	YARD_EVENTS,
	yardEvent,
} from "../src/index.js";
import type { JsonObject } from "../src/json.js";
import { placementYard } from "./support/placement-yard.js";

async function evaluate(
	mode:
		| "complete"
		| "missing"
		| "stale"
		| "over"
		| "duplicate"
		| "reverse"
		| "expire-during-policy"
		| "incompatible-yard"
		| "two-yards"
		| "one-yard-over-budget"
		| "duplicate-id"
		| "tie"
		| "tie-reverse"
		| "all-priced"
		| "all-priced-missing"
		| "selection-mutated"
		| "too-many-quotes"
		| "outside-yard"
		| "catalog-work-binding"
		| "catalog-duplicate"
		| "account-exhausted"
		| "entitlement-exhausted"
		| "reservation-quote"
		| "reservation-identity"
		| "reservation-bound"
		| "reservation-digest"
		| "reservation-scope"
		| "expire-during-reservation"
		| "reservation-mutated-later"
		| "incomparable-units"
		| "unsupported-objective",
) {
	let now = "2026-10-29T12:00:00Z";
	let financialCalls = 0;
	let policyCalls = 0;
	const dir = mkdtempSync(join(tmpdir(), "yard-competing-quotes-"));
	const authority = createSqliteBudgetAdmissionAuthority({
		path: join(dir, "budget.sqlite"),
		now: () => now,
		snapshot: create(BudgetLedgerSnapshotSchema, {
			identity: {
				tenantId: "tenant",
				budgetId: "hosting",
				periodId: "2026-10",
				policyRevision: "r1",
			},
			limitMicros: 100,
			observedAt: "2026-10-29T00:00:00Z",
			validUntil: "2026-11-01T00:00:00Z",
			providerAccounts:
				mode === "account-exhausted"
					? [
							{ providerAccountId: "cheap", limitMicros: 40 },
							{ providerAccountId: "available", limitMicros: 100 },
						]
					: [],
			entitlements:
				mode === "entitlement-exhausted"
					? [
							{
								bucketId: "cheap",
								unit: "request",
								kind: "allowance",
								periodId: "2026-10",
								remainingUnits: 0,
								observedAt: "2026-10-29T00:00:00Z",
								validUntil: "2026-11-01T00:00:00Z",
							},
							{
								bucketId: "available",
								unit: "request",
								kind: "allowance",
								periodId: "2026-10",
								remainingUnits: 2,
								observedAt: "2026-10-29T00:00:00Z",
								validUntil: "2026-11-01T00:00:00Z",
							},
						]
					: [],
		}),
	});
	try {
		const request = buildDeploymentRequestFromParts({
			bindleName: "shop",
			objective: mode === "unsupported-objective" ? "min-latency" : "min-cost",
			ownerTenantId: "tenant",
			yard: placementYard("local", LOCAL_HOST_PROVIDER_ID),
			selectionMode: "compatible-or-generate",
			resources: [
				{ resourceId: "api", port: "hobo:http-service", features: [] },
			],
		});
		const yard = localYardInstance({
			yardId: "yard:a",
			ownerTenantId: "tenant",
			providerId: LOCAL_HOST_PROVIDER_ID,
		});
		const native = createLocalHostCatalog("test-machine");
		const source = native
			.definitions()
			.find((definition) => definition.port === "hobo:http-service");
		if (!source) throw new Error("test provider missing");
		const definitions = [
			{
				...source,
				id: "unknown",
				cost:
					mode.startsWith("all-priced") ||
					mode.startsWith("catalog-") ||
					mode === "selection-mutated" ||
					mode === "incomparable-units"
						? {
								sku: "expensive",
								unit: "hour",
								marginalPrice: "9",
								pricingStatus: "estimate" as const,
							}
						: {
								sku: "",
								unit: "unknown",
								marginalPrice: "",
								pricingStatus: "unknown" as const,
							},
			},
			{
				...source,
				id: "priced",
				cost: {
					sku: "paid",
					unit: "hour",
					marginalPrice: "1",
					pricingStatus: "estimate" as const,
				},
			},
		];
		if (mode === "incomparable-units") {
			const priced = definitions.find((entry) => entry.id === "priced");
			if (!priced) throw new Error("test definition missing");
			priced.cost.unit = "request";
		}
		if (mode === "outside-yard") {
			for (const definition of definitions)
				definition.regions = ["external", "local"];
		}
		const catalog = {
			catalogHash: native.catalogHash,
			definitions: () => definitions,
		};
		const secondYard = localYardInstance({
			yardId: "yard:other",
			ownerTenantId: "tenant",
			providerId: LOCAL_HOST_PROVIDER_ID,
		});
		const yards =
			mode === "two-yards" ||
			mode === "one-yard-over-budget" ||
			mode === "catalog-work-binding"
				? [yard, secondYard]
				: [yard];
		const quotes = yards.flatMap((candidateYard) => {
			const plans = prepareYardHostingWorkCandidates({
				request,
				brokerId: "broker:test",
				ownerTenantId: "tenant",
				catalog,
				yardId: candidateYard.yardId,
				providerId: LOCAL_HOST_PROVIDER_ID,
			});
			if ("error" in plans) throw new Error(plans.error);
			return plans.candidates.map((plan) => {
				const id = plan.placements[0]?.definitionId;
				const region = plan.placements[0]?.region;
				const total =
					mode === "catalog-work-binding"
						? id === "unknown"
							? 0
							: candidateYard.yardId === "yard:a"
								? 5
								: 2
						: mode === "outside-yard" && region === "external"
							? 0
							: mode === "tie" || mode === "tie-reverse"
								? 1
								: candidateYard.yardId === "yard:other"
									? mode === "one-yard-over-budget"
										? id === "unknown"
											? 5
											: 6
										: id === "unknown"
											? 0
											: 3
									: id === "unknown"
										? 1
										: 2;
				return create(HostingQuoteSchema, {
					quoteId:
						mode === "duplicate-id"
							? "same-id"
							: `quote-${candidateYard.yardId}-${id}-${region}`,
					yardId: candidateYard.yardId,
					providerId: LOCAL_HOST_PROVIDER_ID,
					ownerTenantId: "tenant",
					currency: "USD",
					totalMicros: total,
					liabilityBoundMicros:
						mode === "one-yard-over-budget" && candidateYard.yardId === "yard:a"
							? 101
							: candidateYard.yardId === "yard:other" && id === "unknown"
								? 20
								: id === "unknown"
									? mode === "over"
										? 101
										: 50
									: 30,
					providerAccounts:
						mode === "account-exhausted"
							? [
									{
										providerAccountId: id === "unknown" ? "cheap" : "available",
										liabilityMicros: id === "unknown" ? 50 : 30,
									},
								]
							: [],
					entitlementClaims:
						mode === "entitlement-exhausted"
							? [
									{
										bucketId: id === "unknown" ? "cheap" : "available",
										unit: "request",
										units: 1,
										kind: "allowance",
									},
								]
							: [],
					components: [{ name: "execution", costMicros: total }],
					requestDigest: contentHashOf(request),
					workDigest: plan.workDigest,
					observedAt: "2026-10-29T00:00:00Z",
					validUntil:
						mode === "stale" && id === "unknown"
							? "2026-10-29T01:00:00Z"
							: (mode === "expire-during-policy" ||
										mode === "expire-during-reservation") &&
									id === "priced"
								? "2026-10-30T00:00:00Z"
								: "2026-11-01T00:00:00Z",
				});
			});
		});
		if (mode === "catalog-work-binding") quotes.reverse();
		if (mode === "catalog-duplicate") {
			const selected = quotes.find((quote) =>
				quote.quoteId.includes("-priced-"),
			);
			if (!selected) throw new Error("test quote missing");
			quotes.push(selected);
		}
		if (mode === "missing" || mode === "all-priced-missing") quotes.pop();
		if (mode === "duplicate") {
			const first = quotes[0];
			if (!first) throw new Error("test quote missing");
			quotes.push(first);
		}
		if (mode === "reverse" || mode === "tie-reverse") quotes.reverse();
		if (mode === "too-many-quotes") {
			const first = quotes[0];
			if (!first) throw new Error("test quote missing");
			while (quotes.length <= 128) quotes.push(first);
		}
		const priorEvents = [
			yardEvent(YARD_EVENTS.Registered, { yard }),
			yardEvent(YARD_EVENTS.Ready, { yardId: yard.yardId }),
		];
		if (
			mode === "two-yards" ||
			mode === "one-yard-over-budget" ||
			mode === "catalog-work-binding"
		)
			priorEvents.push(
				yardEvent(YARD_EVENTS.Registered, { yard: secondYard }),
				yardEvent(YARD_EVENTS.Ready, { yardId: secondYard.yardId }),
			);
		if (mode === "incompatible-yard") {
			const other = localYardInstance({
				yardId: "yard:other",
				ownerTenantId: "other-tenant",
				providerId: LOCAL_HOST_PROVIDER_ID,
			});
			priorEvents.push(
				yardEvent(YARD_EVENTS.Registered, { yard: other }),
				yardEvent(YARD_EVENTS.Ready, { yardId: other.yardId }),
			);
		}
		const routedAuthority =
			mode === "unsupported-objective"
				? {
						...authority,
						read(...args: Parameters<typeof authority.read>) {
							financialCalls++;
							return authority.read(...args);
						},
						lookup(...args: Parameters<typeof authority.lookup>) {
							financialCalls++;
							return authority.lookup(...args);
						},
						reserve(...args: Parameters<typeof authority.reserve>) {
							financialCalls++;
							return authority.reserve(...args);
						},
					}
				: mode.startsWith("reservation-") ||
						mode === "expire-during-reservation"
					? {
							...authority,
							reserve(input: Parameters<typeof authority.reserve>[0]) {
								const held = authority.reserve(input);
								if (mode === "reservation-mutated-later") {
									queueMicrotask(() => {
										held.quoteId = "mutated-after-return";
									});
									return held;
								}
								if (mode === "expire-during-reservation")
									now = "2026-10-31T00:00:00Z";
								if (mode === "reservation-quote")
									return { ...held, quoteId: "different" };
								if (mode === "reservation-identity")
									return { ...held, identity: undefined };
								if (mode === "reservation-bound")
									return { ...held, reservedMicros: 0 };
								if (mode === "reservation-digest")
									return { ...held, quoteDigest: "different" };
								if (mode === "reservation-scope")
									return {
										...held,
										providerAccounts: [
											{
												$typeName:
													"hobo.broker.yard.ProviderAccountExposure" as const,
												providerAccountId: "different",
												liabilityMicros: 50,
											},
										],
									};
								return held;
							},
						}
					: authority;
		const hostingBudget =
			mode.startsWith("all-priced") || mode === "selection-mutated"
				? {
						authority: routedAuthority,
						quotes,
						now: () => now,
						quoteSelection: "complete" as const,
					}
				: { authority: routedAuthority, quotes, now: () => now };
		const result = await resolveBindleDeployment(request, {
			brokerId: "broker:test",
			ownerTenantId: "tenant",
			catalog,
			seedLocalYard: false,
			priorEvents,
			hostingBudget,
			authorizeHosting(input) {
				policyCalls++;
				if (mode === "expire-during-policy") now = "2026-10-31T00:00:00Z";
				if (mode === "selection-mutated")
					Object.assign(hostingBudget, { quoteSelection: "catalog" });
				return {
					gate: { effect: "allow", reasons: [], events: [] },
					proof: create(HostingPolicyProofSchema, {
						requestDigest: input.requestDigest,
						quoteId: input.quote.quoteId,
						quoteDigest: input.quoteDigest,
						identity: input.identity,
						effect: "allow",
						policyHash: "approved",
						evidenceRef: "policy",
						obligationsSatisfied: true,
					}),
				};
			},
		});
		return {
			result,
			reserved: authority.read(now).reservedMicros,
			financialCalls,
			policyCalls,
		};
	} finally {
		authority.close();
		rmSync(dir, { recursive: true, force: true });
	}
}

it("rejects unsupported objectives without reserving a budget", async () => {
	const { result, reserved, financialCalls, policyCalls } = await evaluate(
		"unsupported-objective",
	);
	expect(result.outcome).toBe("rejected");
	expect(result.reasons).toEqual([
		{
			plane: "placement",
			code: "unsupported-yard-objective",
			message: "unsupported Yard objective: min-latency",
		},
	]);
	expect(reserved).toBe(0);
	expect(financialCalls).toBe(0);
	expect(policyCalls).toBe(0);
});

it.each(["complete", "reverse", "incompatible-yard", "outside-yard"] as const)(
	"selects the least complete quote regardless of input order: %s",
	async (mode) => {
		const { result, reserved } = await evaluate(mode);
		expect(result.outcome).toBe("resolved");
		expect(result.receipt?.costRouting).toBe("whole-quote");
		if (!result.receipt) throw new Error("receipt missing");
		const wire = fromBinary(
			YardPlacementReceiptSchema,
			toBinary(
				YardPlacementReceiptSchema,
				create(YardPlacementReceiptSchema, result.receipt),
			),
		);
		expect(wire.costRouting).toBe("whole-quote");
		expect(wire.budgetEvaluation).toBe("evaluated");
		expect(wire.fundingSource).toBe("budget");
		expect(wire.localHostingProof).toBeUndefined();
		expect(result.placements[0]).toMatchObject({
			definitionId: "unknown",
			pricingStatus: "unknown",
			marginalPrice: "",
			region: "local",
		});
		expect(reserved).toBe(50);
	},
);
it("uses whole-work quotes instead of marginal prices when explicitly requested", async () => {
	const { result, reserved } = await evaluate("all-priced");
	expect(result.outcome).toBe("resolved");
	expect(result.placements[0]).toMatchObject({
		definitionId: "unknown",
		pricingStatus: "estimate",
		marginalPrice: "9",
	});
	expect(reserved).toBe(50);
});
it("ranks compatible Yards by their least affordable complete quote", async () => {
	const { result, reserved } = await evaluate("two-yards");
	expect(result.outcome).toBe("resolved");
	expect(result.receipt?.selectedYardId).toBe("yard:other");
	expect(result.receipt?.costRouting).toBe("whole-quote");
	expect(result.placements[0]?.definitionId).toBe("unknown");
	expect(reserved).toBe(20);
});
it("compares Yards using quotes bound to the catalog-selected work", async () => {
	const { result, reserved } = await evaluate("catalog-work-binding");
	expect(result.outcome).toBe("resolved");
	expect(result.receipt?.selectedYardId).toBe("yard:other");
	expect(result.receipt?.costRouting).toBe("catalog");
	expect(result.placements[0]?.definitionId).toBe("priced");
	expect(reserved).toBe(30);
});
it("rejects duplicate quotes for catalog-selected work before reservation", async () => {
	const { result, reserved } = await evaluate("catalog-duplicate");
	expect(result.outcome).toBe("rejected");
	expect(reserved).toBe(0);
});
it("skips an over-budget Yard and selects another compatible Yard", async () => {
	const { result, reserved } = await evaluate("one-yard-over-budget");
	expect(result.outcome).toBe("resolved");
	expect(result.receipt?.selectedYardId).toBe("yard:other");
	expect(reserved).toBe(20);
});
it("breaks equal quote totals independently of quote order", async () => {
	const first = await evaluate("tie");
	const second = await evaluate("tie-reverse");
	expect(first.result.outcome).toBe("resolved");
	expect(second.result.outcome).toBe("resolved");
	expect(first.result.placements[0]?.definitionId).toBe(
		second.result.placements[0]?.definitionId,
	);
});
it.each(["account-exhausted", "entitlement-exhausted"] as const)(
	"selects affordable scope when cheapest quote cannot be reserved: %s",
	async (mode) => {
		const { result, reserved } = await evaluate(mode);
		expect(result.outcome).toBe("resolved");
		expect(result.placements[0]?.definitionId).toBe("priced");
		expect(reserved).toBe(30);
	},
);
it("selects another quote when the cheapest liability exceeds the budget", async () => {
	const { result, reserved } = await evaluate("over");
	expect(result.outcome).toBe("resolved");
	expect(result.placements[0]?.definitionId).toBe("priced");
	expect(reserved).toBe(30);
});
it.each([
	"missing",
	"stale",
	"duplicate",
	"duplicate-id",
	"expire-during-policy",
	"all-priced-missing",
	"selection-mutated",
	"too-many-quotes",
] as const)(
	"rejects incomplete or ambiguous quote sets without a hold: %s",
	async (mode) => {
		const { result, reserved } = await evaluate(mode);
		expect(result.outcome).toBe("rejected");
		expect(reserved).toBe(0);
	},
);

it("validates real funded wire receipts and rejects inconsistent financial evidence", async () => {
	const { result } = await evaluate("complete");
	if (!result.receipt) throw new Error("receipt missing");
	const receipt = JSON.parse(
		toJsonString(
			YardPlacementReceiptSchema,
			create(YardPlacementReceiptSchema, result.receipt),
			{ useProtoFieldName: true, alwaysEmitImplicit: true },
		),
	);
	const directory = mkdtempSync(join(tmpdir(), "yard-funded-cue-"));
	const schema = fileURLToPath(
		new URL("../data-models/yard_placement.cue", import.meta.url),
	);
	const cue = process.env.HOBO_CUE_BIN ?? "cue";
	const vet = (value: JsonObject) => {
		const file = join(directory, "receipt.json");
		writeFileSync(file, JSON.stringify(value));
		return spawnSync(
			cue,
			["vet", "-c", "-d", "#YardPlacementReceipt", schema, file],
			{ encoding: "utf8", timeout: 15000 },
		);
	};
	try {
		const valid = vet(receipt);
		expect(valid.status, valid.stderr || valid.error?.message).toBe(0);
		for (const field of [
			"hosting_quote",
			"hosting_policy_proof",
			"budget_reservation",
		]) {
			const incomplete = structuredClone(receipt);
			delete incomplete[field];
			expect(vet(incomplete).status, field).not.toBe(0);
		}
		for (const mutate of [
			(value: typeof receipt) => {
				value.budget_evaluation = "not-evaluated";
			},
			(value: typeof receipt) => {
				value.funding_source = "local-proof";
			},
			(value: typeof receipt) => {
				value.hosting_quote.yard_id = "other";
			},
			(value: typeof receipt) => {
				value.hosting_quote.provider_id = "other";
			},
			(value: typeof receipt) => {
				value.hosting_quote.owner_tenant_id = "other";
			},
			(value: typeof receipt) => {
				value.hosting_policy_proof.quote_digest = "0".repeat(64);
			},
			(value: typeof receipt) => {
				value.budget_reservation.request_digest = "other";
			},
			(value: typeof receipt) => {
				value.budget_reservation.reserved_micros = 0;
			},
			(value: typeof receipt) => {
				value.budget_reservation.status = "released";
			},
			(value: typeof receipt) => {
				value.hosting_policy_proof.obligations_satisfied = false;
			},
		]) {
			const inconsistent = structuredClone(receipt);
			mutate(inconsistent);
			expect(vet(inconsistent).status).not.toBe(0);
		}
		for (const [mode, field, key] of [
			["account-exhausted", "provider_accounts", "provider_account_id"],
			["entitlement-exhausted", "entitlement_claims", "bucket_id"],
		] as const) {
			const scopedResult = await evaluate(mode);
			if (!scopedResult.result.receipt)
				throw new Error("scoped receipt missing");
			const scoped = JSON.parse(
				toJsonString(
					YardPlacementReceiptSchema,
					create(YardPlacementReceiptSchema, scopedResult.result.receipt),
					{ useProtoFieldName: true, alwaysEmitImplicit: true },
				),
			);
			const scopedValid = vet(scoped);
			expect(scopedValid.status, scopedValid.stderr).toBe(0);
			const reordered = structuredClone(scoped);
			const additional = {
				...reordered.hosting_quote[field][0],
				[key]: "second-scope",
			};
			if (field === "provider_accounts") additional.liability_micros = 0;
			reordered.hosting_quote[field].push(additional);
			reordered.budget_reservation[field].unshift(additional);
			expect(vet(reordered).status).toBe(0);
			const duplicate = structuredClone(reordered);
			duplicate.hosting_quote[field][1][key] =
				duplicate.hosting_quote[field][0][key];
			expect(vet(duplicate).status).not.toBe(0);
			scoped.budget_reservation[field][0][key] = "wrong-scope";
			expect(vet(scoped).status).not.toBe(0);
		}
		const zero = structuredClone(receipt);
		zero.hosting_quote.total_micros = 0;
		zero.hosting_quote.liability_bound_micros = 0;
		zero.hosting_quote.components[0].cost_micros = 0;
		zero.budget_reservation.reserved_micros = 0;
		delete zero.hosting_quote.total_micros;
		delete zero.hosting_quote.components[0].cost_micros;
		delete zero.budget_reservation.reserved_micros;
		expect(vet(zero).status).toBe(0);
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

it.each([
	"reservation-quote",
	"reservation-identity",
	"reservation-bound",
	"reservation-digest",
	"reservation-scope",
] as const)(
	"rejects inconsistent reservation evidence after a hold: %s",
	async (mode) => {
		const { result, reserved } = await evaluate(mode);
		expect(result.outcome).toBe("rejected");
		expect(result.receipt).toBeUndefined();
		expect(reserved).toBe(50);
	},
);

it("retains the hold when a competing quote expires during reservation", async () => {
	const { result, reserved } = await evaluate("expire-during-reservation");
	expect(result.outcome).toBe("rejected");
	expect(result.receipt).toBeUndefined();
	expect(reserved).toBe(50);
});

it("snapshots returned reservation evidence before later host mutation", async () => {
	const { result, reserved } = await evaluate("reservation-mutated-later");
	expect(result.outcome).toBe("resolved");
	expect(result.receipt?.budgetReservation?.quoteId).toBe(
		result.receipt?.hostingQuote?.quoteId,
	);
	expect(reserved).toBe(50);
});

it("uses complete quotes when catalog prices have incomparable units", async () => {
	const { result, reserved } = await evaluate("incomparable-units");
	expect(result.outcome).toBe("resolved");
	expect(result.receipt?.costRouting).toBe("whole-quote");
	expect(result.placements[0]).toMatchObject({
		definitionId: "unknown",
		pricingStatus: "estimate",
	});
	expect(reserved).toBe(50);
});
