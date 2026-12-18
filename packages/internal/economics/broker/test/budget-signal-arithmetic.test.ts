import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { BUDGET_EVENTS, foldBudgetSignals } from "../src/budget-signals.js";

const usage = (costUsd: number) => ({
	type: "meter.UsageRecorded",
	data: { tenantId: "tenant-a", budgetId: "ci", periodId: "manual-1", costUsd },
});
const credit = (amountUsd: number) => ({
	type: BUDGET_EVENTS.CreditApplied,
	data: {
		tenantId: "tenant-a",
		budgetId: "ci",
		periodId: "manual-1",
		amountUsd,
	},
});
const policy = {
	budgetUsd: 1,
	identity: {
		tenantId: "tenant-a",
		budgetId: "ci",
		periodId: "manual-1",
		policyRevision: "r1",
	},
};

describe("budget signal decimal arithmetic", () => {
	it("does not cross before spend reaches the exact threshold", () => {
		const result = foldBudgetSignals([usage(0.9999999996)], policy);
		expect(result.state.crossed["1"]).toBe(false);
		expect(result.signals.map((signal) => signal.type)).toEqual([
			BUDGET_EVENTS.StateReset,
		]);
	});

	it("handles thresholds and charges below a nanodollar", () => {
		const tiny = { ...policy, budgetUsd: 0.0000000006 };
		const below = foldBudgetSignals([usage(0.00000000055)], tiny);
		expect(below.signals.map((signal) => signal.type)).toEqual([
			BUDGET_EVENTS.StateReset,
		]);
		const exact = foldBudgetSignals(
			[usage(0.00000000055), usage(0.00000000005)],
			tiny,
		);
		expect(exact.signals.map((signal) => signal.type)).toEqual([
			BUDGET_EVENTS.StateReset,
			BUDGET_EVENTS.ThresholdCrossed,
		]);
		expect(exact.signals[1]?.data.thresholdUsd).toBe(0.0000000006);
	});

	it("emits recovery when a small credit moves spend below the threshold", () => {
		const result = foldBudgetSignals([usage(1), credit(0.0000000004)], policy);
		expect(result.signals.map((signal) => signal.type)).toEqual([
			BUDGET_EVENTS.StateReset,
			BUDGET_EVENTS.ThresholdCrossed,
			BUDGET_EVENTS.Recovered,
		]);
	});

	it("sums serialized decimal amounts without binary floating point drift", () => {
		const result = foldBudgetSignals([usage(0.1), usage(0.2)], policy);
		expect(result.state.spentUsd).toBe(0.3);
		expect(result.state.netSpentUsd).toBe(0.3);
	});

	it("refuses a threshold or transition that cannot be represented on the numeric wire", () => {
		expect(() =>
			foldBudgetSignals([], {
				...policy,
				budgetUsd: Number.MIN_VALUE,
				thresholds: [0.1],
			}),
		).toThrow(/precision|represent/iu);
		expect(() =>
			foldBudgetSignals([usage(1), credit(0.00000000000000001)], policy),
		).toThrow(/precision|represent/iu);
	});

	it("matches integer sub-nanodollar threshold decisions across generated histories", () => {
		fc.assert(
			fc.property(
				fc.integer({ min: 1, max: 100 }),
				fc.array(
					fc.record({
						credit: fc.boolean(),
						units: fc.integer({ min: 0, max: 150 }),
					}),
					{ maxLength: 10 },
				),
				(budgetUnits, entries) => {
					let net = 0n;
					let crossed = false;
					const expected: string[] = [BUDGET_EVENTS.StateReset];
					for (const entry of entries) {
						net += BigInt(entry.units) * (entry.credit ? -1n : 1n);
						const next = net >= BigInt(budgetUnits);
						if (next !== crossed)
							expected.push(
								next ? BUDGET_EVENTS.ThresholdCrossed : BUDGET_EVENTS.Recovered,
							);
						crossed = next;
					}
					const facts = entries.map((entry) =>
						entry.credit
							? credit(entry.units / 1e10)
							: usage(entry.units / 1e10),
					);
					const actual = foldBudgetSignals(facts, {
						budgetUsd: budgetUnits / 1e10,
						identity: policy.identity,
					});
					expect(actual.signals.map((signal) => signal.type)).toEqual(expected);
					expect(actual.state.crossed["1"]).toBe(crossed);
				},
			),
			{ seed: 614510, numRuns: 500 },
		);
	});
});
