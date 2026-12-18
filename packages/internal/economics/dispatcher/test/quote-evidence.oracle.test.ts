import {
	formatDecimal,
	isQuoteVector,
	QuoteEngine,
	type QuoteScenario,
	type QuoteVector,
} from "@hobo/economics-pricing";
import { differs, oracleProperty, pass } from "@tanstack/oracles";
import * as fc from "fast-check";
import { rankingEvidence } from "../src/quote-evidence.js";
import { zeroCostCommitmentDispatchScenario } from "./quoted-dispatch-fixtures.js";

const cases = [
	"complete",
	"ends at horizon",
	"negative invoice",
	"missing state",
	"missing incremental",
	"missing bill",
	"invalid bill",
	"invalid currency",
	"missing eligibility",
	"ineligible",
	"unpriced line",
	"missing waste amount",
	"missing waste value",
	"invalid waste",
	"negative waste",
	"foreign waste currency",
	"invalid start",
	"future bucket",
	"short bucket",
	"closed instant",
	"invalid expiry",
	"expired bucket",
] as const;
type Variant = (typeof cases)[number];
type History = { variant: Variant; cents: number };
const law = "ranking-ready-financial-evidence";

function vary(
	variant: Variant,
	quote: QuoteVector,
	scenario: QuoteScenario,
): void {
	const money = quote.incremental?.billed;
	const waste = quote.projectedWaste[0];
	const amount = waste?.amount?.value;
	if (
		!money ||
		!quote.incremental ||
		!quote.eligibility ||
		!waste?.amount ||
		amount?.case !== "money"
	)
		throw new Error("expected spend commitment fixture");
	switch (variant) {
		case "complete":
			return;
		case "ends at horizon":
			waste.bucketEnd = scenario.horizon;
			return;
		case "negative invoice":
			money.decimal = "-1";
			return;
		case "invalid start":
			waste.bucketStart = "not-a-date";
			return;
		case "future bucket":
			waste.bucketStart = "2026-01-01T00:15:00Z";
			return;
		case "short bucket":
			waste.bucketEnd = "2026-01-01T00:15:00Z";
			return;
		case "closed instant":
			scenario.horizon = scenario.at;
			waste.bucketEnd = scenario.at;
			return;
		case "missing state":
			delete scenario.state;
			return;
		case "missing incremental":
			delete quote.incremental;
			return;
		case "missing bill":
			delete quote.incremental.billed;
			return;
		case "invalid bill":
			money.decimal = "NaN";
			return;
		case "invalid currency":
			money.currency = "";
			return;
		case "missing eligibility":
			delete quote.eligibility;
			return;
		case "ineligible":
			quote.eligibility.eligible = false;
			return;
		case "unpriced line":
			quote.unpriced.push({
				$typeName: "hobo.pricing.UnpricedItem",
				agreementRef: "a",
				chargeId: "usage",
				productRef: "runner",
				reason: "missing price",
			});
			return;
		case "missing waste amount":
			delete waste.amount;
			return;
		case "missing waste value":
			waste.amount.value = { case: undefined };
			return;
		case "invalid waste":
			amount.value.decimal = "NaN";
			return;
		case "negative waste":
			amount.value.decimal = "-0.01";
			return;
		case "foreign waste currency":
			amount.value.currency = "EUR";
			return;
		case "invalid expiry":
			waste.bucketEnd = "bad";
			return;
		case "expired bucket":
			waste.bucketEnd = scenario.at;
			return;
	}
}

oracleProperty({
	id: law,
	owns: ["src/quote-evidence.ts#rankingEvidence"],
	law: {
		statement:
			"Automatic dispatch admits a quote only with complete state, explicit eligibility, an exact incremental bill, and comparable monetary waste with a current expiry. A missing or invalid ranking input yields no admission evidence.",
		authority:
			"https://linear.app/quickdeploy-ai/document/provider-pricing-and-commercial-terms-archived-design-ca423c46cc0b §§6.4, 7.4, 10.8–10.11 and packages/internal/economics/pricing/data-models/pricing.cue",
		limits:
			"The current rating engine produces monetary spend commitments. The driver varies one field on the real pricing result at the typed package boundary.",
	},
	histories: {
		arbitrary: fc.record({
			variant: fc.constantFrom(...cases),
			cents: fc.integer({ min: 0, max: 9999 }),
		}),
		runs: 30,
		bases: 1,
		fixedSeeds: [716],
		states: [...cases],
		constructed: cases.map((variant) => ({
			name: variant,
			enters: [variant],
			build: (h: History) => ({ ...h, variant }),
		})),
	},
	reached: (h) => [h.variant],
	model: (h) => {
		const valid = ["complete", "ends at horizon", "negative invoice"].includes(
			h.variant,
		);
		if (!valid) return null;
		const expectedBill = h.variant === "negative invoice" ? "-1" : "0";
		return {
			bill: expectedBill,
			currency: "USD",
			decimal: expectedBill,
			waste: String(h.cents / 100),
			expiry:
				h.variant === "ends at horizon"
					? "2026-01-01T00:30:00.000Z"
					: "2026-01-20T00:00:00.000Z",
			tenant: "tenant-a",
		};
	},
	driver(h, observe) {
		const remaining = `${10 + Math.floor(h.cents / 100)}.${String(h.cents % 100).padStart(2, "0")}`;
		const scenario = zeroCostCommitmentDispatchScenario(
			"a",
			"2026-01-20T00:00:00Z",
			{ remaining, total: remaining, used: "0" },
		);
		const quote = QuoteEngine.quote(scenario);
		if (!isQuoteVector(quote)) throw new Error(quote.message);
		vary(h.variant, quote, scenario);
		try {
			const evidence = rankingEvidence(quote, scenario);
			observe(
				"admission",
				evidence
					? {
							bill: evidence.incrementalBilled.decimal,
							currency: evidence.incrementalBilled.currency,
							decimal: formatDecimal(evidence.billedDecimal),
							waste: formatDecimal(evidence.wasteTotal),
							expiry: new Date(evidence.earliestExpiry).toISOString(),
							tenant: evidence.tenantId,
						}
					: null,
			);
		} catch (error) {
			observe("admission", { error: String(error) });
		}
	},
	check: (_, trace, expected) =>
		differs("admission", law, trace[0]?.value, expected) ?? pass,
	calibrations: [
		{
			name: "trust a bill with no eligibility decision",
			law,
			history: { constructed: "missing eligibility" },
			corrupt: (trace) =>
				trace.map((entry) => ({
					...entry,
					value: { bill: "0" },
				})),
		},
	],
});
