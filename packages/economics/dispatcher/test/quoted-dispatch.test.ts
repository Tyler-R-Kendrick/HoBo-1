import { describe, expect, it } from "vitest";
import {
	decideQuotedDispatch,
	QUOTED_DISPATCH_SCHEMA_VERSION,
} from "../src/quoted-dispatch.js";
import {
	dispatchQuoteScenario,
	staleDispatchQuoteScenario,
	zeroCostCommitmentDispatchScenario,
} from "./quoted-dispatch-fixtures.js";

describe("quoted dispatcher", () => {
	it("ranks exact incremental billed decimals and removes advisory allocation", () => {
		const decision = decideQuotedDispatch({
			dispatchId: "quoted-dispatch",
			category: "runner",
			objective: "min-incremental-billed",
			candidates: [
				{
					providerId: "expensive",
					scenario: dispatchQuoteScenario("expensive", "0.1"),
				},
				{
					providerId: "cheap",
					scenario: dispatchQuoteScenario("cheap", "0.09"),
				},
			],
		});

		expect(decision).toMatchObject({
			ok: true,
			schema: QUOTED_DISPATCH_SCHEMA_VERSION,
			budget: { evaluation: "not-evaluated", reservation: "not-created" },
			selectedProvider: "cheap",
			objective: "min-incremental-billed",
		});
		if (!decision.ok) throw new Error(decision.reason);
		expect(decision.ranking[0]?.incrementalBilled).toMatchObject({
			decimal: "0.9",
			currency: "USD",
		});
		expect(decision.ranking[0]?.quote).not.toHaveProperty("allocatedEffective");
		expect(decision.dispatchEvent.type).toBe("dispatch.Decided");
		expect(decision.dispatchEvent.data.budget).toEqual(decision.budget);
	});

	it("uses sooner projected waste expiry for zero-cost ties (§10.11)", () => {
		const decision = decideQuotedDispatch({
			dispatchId: "quoted-dispatch-tie",
			category: "runner",
			candidates: [
				{
					providerId: "provider-later",
					scenario: zeroCostCommitmentDispatchScenario(
						"provider-later",
						"2026-01-31T23:59:59Z",
					),
				},
				{
					providerId: "provider-sooner",
					scenario: zeroCostCommitmentDispatchScenario(
						"provider-sooner",
						"2026-01-15T00:00:00Z",
					),
				},
			],
		});

		expect(decision.ok).toBe(true);
		if (!decision.ok) throw new Error(decision.reason);
		expect(decision.selectedProvider).toBe("provider-sooner");
	});

	it("fails closed instead of treating rejected pricing as zero", () => {
		const decision = decideQuotedDispatch({
			dispatchId: "quoted-dispatch-stale",
			category: "runner",
			candidates: [
				{ providerId: "stale", scenario: staleDispatchQuoteScenario("stale") },
			],
		});

		expect(decision).toMatchObject({
			ok: false,
			schema: QUOTED_DISPATCH_SCHEMA_VERSION,
			budget: { evaluation: "not-evaluated", reservation: "not-created" },
			reason: "no completely priced dispatch candidates",
			rejectedCandidates: [{ providerId: "stale", code: "STALE_OBSERVATION" }],
		});
	});
});
