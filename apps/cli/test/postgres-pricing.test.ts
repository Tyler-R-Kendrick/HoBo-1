import { type PostgresOffer, placePostgresFleet } from "@hobo/cloud-defaults";
import { parseQuoteScenario } from "@hobo/economics-pricing";
import { describe, expect, it } from "vitest";
import {
	type PostgresCommercialPricing,
	postgresCommercialFeeSource,
} from "../src/postgres-pricing.js";

function commercialPricing(validUntil: string): PostgresCommercialPricing {
	const at = "2026-12-01T00:00:00Z";
	const horizon = "2027-01-01T00:00:00Z";
	const effective = { start: at, end: horizon };
	const scenario = parseQuoteScenario({
		catalog: {
			products: [{ id: "prisma-plan", providerId: "prisma" }],
			rateCards: [
				{
					id: "prisma-card",
					version: "2026-12",
					currency: "USD",
					effective,
					charges: [
						{
							base: { id: "subscription", invoiceBehavior: "itemized" },
							fixed: {
								cadence: "monthly",
								timing: "advance",
								proration: "none",
								amount: { decimal: "0", currency: "USD" },
							},
						},
						...["storage", "transfer"].map((dimension) => ({
							base: { id: dimension, invoiceBehavior: "itemized" },
							usage: {
								dimension,
								timing: "arrears",
								perUnit: { decimal: "5", currency: "USD" },
							},
						})),
					],
				},
			],
		},
		state: {
			agreements: [
				{
					id: "prisma-contract",
					productId: "prisma-plan",
					status: "active",
					term: effective,
					billingPeriod: { interval: "monthly" },
					rateSchedule: [{ rateCardId: "prisma-card", effective }],
					evidence: {
						source: "fixture:prisma",
						observedAt: at,
						validFrom: at,
						validUntil,
						evidenceHash: "fixture-prisma-hash",
					},
				},
			],
		},
	});
	const catalog = scenario?.catalog;
	const agreement = scenario?.state?.agreements[0];
	if (catalog === undefined || agreement === undefined)
		throw new Error("missing pricing fixture");
	return {
		catalog,
		at,
		horizon,
		binding: (offer) =>
			offer.id === "priced"
				? {
						agreement,
						providerId: "prisma",
						monthlyFeeChargeId: "subscription",
					}
				: undefined,
	};
}

describe("dated PostgreSQL fees", () => {
	const priced: PostgresOffer = {
		provider: "prisma-postgres",
		id: "priced",
		health: "reachable",
	};
	const unbound: PostgresOffer = {
		provider: "prisma-postgres",
		id: "unbound",
		health: "reachable",
		probeLatencyMs: 1,
	};
	it("quotes only the bound offer and keeps fee evidence separate from usage rates", () => {
		const placement = placePostgresFleet([unbound, priced], {
			quoteMonthlyFee: postgresCommercialFeeSource(
				commercialPricing("2027-01-01T00:00:00Z"),
			),
		});
		expect(placement.writer).toMatchObject({
			id: "priced",
			monthlyFeeMicros: 0,
			monthlyFeeEvidence: {
				rateCardId: "prisma-card",
				chargeId: "subscription",
				source: "fixture:prisma",
				evidenceHash: "fixture-prisma-hash",
			},
		});
	});
	it("leaves stale and missing fees unknown", () => {
		const pricing = commercialPricing("2026-12-15T00:00:00Z");
		expect(
			placePostgresFleet([priced], {
				quoteMonthlyFee: postgresCommercialFeeSource(pricing),
			}).writer?.monthlyFeeMicros,
		).toBeUndefined();
		expect(
			placePostgresFleet([unbound], {
				quoteMonthlyFee: postgresCommercialFeeSource(pricing),
			}).writer?.monthlyFeeEvidence,
		).toBeUndefined();
	});
});
