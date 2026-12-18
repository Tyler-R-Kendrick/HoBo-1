import { describe, expect, expectTypeOf, it } from "vitest";
import {
	BudgetRouterError,
	type BudgetServiceOffer,
	selectBudgetTarget,
} from "../src/budget-target.js";

function offer(endpoint: string, cost: number, credit = 0) {
	return {
		target: { route: () => endpoint },
		endpointUrl: `https://${endpoint}.example.test`,
		estimatedMonthlyCostMicros: cost,
		remainingCreditsMicros: credit,
		healthy: true,
	} satisfies BudgetServiceOffer;
}

describe("budget selection across imported targets", () => {
	const first = offer("west", 8);
	const second = offer("north", 3);
	const third = offer("east", 7, 7);

	it("hands routing the exact imported target and selects the cheaper offer when credits run out", () => {
		const initial = selectBudgetTarget({
			offers: [first, second, third],
			budgetCeilingMicros: 5,
		});
		expect(initial.selected).toBe(third);
		expect(initial.selected.target.route()).toBe("east");
		expect(initial.fallback).toBe(second);
		expect(initial.netCostMicros).toBe(0);
		expect(initial.reason).toBe("credits-preferred");
		const offers = [first, second, { ...third, remainingCreditsMicros: 0 }];
		const next = selectBudgetTarget({ offers, budgetCeilingMicros: 5 });
		expect(next.selected).toBe(second);
		expect(next.reason).toBe("lowest-cost-within-budget");
		expect(() =>
			selectBudgetTarget({ offers, budgetCeilingMicros: 2 }),
		).toThrow(BudgetRouterError);
	});

	it("excludes unhealthy targets and never chooses an undeclared fallback", () => {
		const decision = selectBudgetTarget({
			offers: [first, { ...third, healthy: false }],
			budgetCeilingMicros: 10,
		});
		expect(decision.selected).toBe(first);
		expect(decision.fallback).toBeUndefined();
		expect(() =>
			selectBudgetTarget({ offers: [], budgetCeilingMicros: 0 }),
		).toThrow(
			expect.objectContaining({
				_tag: "BudgetRouterError",
				reason: "no-healthy-offers",
			}),
		);
	});

	it("resolves ties in Station order and retains the actual incumbent handle", () => {
		const duplicate = { ...second, target: { route: () => "another origin" } };
		const offers = [duplicate, second];
		expect(
			selectBudgetTarget({ offers, budgetCeilingMicros: 3 }).selected,
		).toBe(duplicate);
		const held = selectBudgetTarget({
			offers,
			budgetCeilingMicros: 3,
			incumbent: second.target,
			minSavingsToSwitchMicros: 1,
		});
		expect(held.selected).toBe(second);
		expect(held.fallback).toBe(duplicate);
		expect(held.reason).toBe("incumbent-held-hysteresis");
	});

	it("rejects string-only target declarations", () => {
		const invalid = [undefined, null, "provider-id"] as const;
		expectTypeOf<
			Extract<(typeof invalid)[number], BudgetServiceOffer["target"]>
		>().toBeNever();
		for (const target of invalid) {
			expect(() =>
				selectBudgetTarget({
					// @ts-expect-error
					offers: [{ ...second, target }],
					budgetCeilingMicros: 3,
				}),
			).toThrow(/target object/);
		}
	});

	it.each([-1, Number.NaN, Number.POSITIVE_INFINITY, 1.5])(
		"rejects invalid financial input %s",
		(value) => {
			expect(() =>
				selectBudgetTarget({ offers: [third], budgetCeilingMicros: value }),
			).toThrow(TypeError);
			expect(() =>
				selectBudgetTarget({
					offers: [{ ...third, remainingCreditsMicros: value }],
					budgetCeilingMicros: 5,
				}),
			).toThrow(TypeError);
			expect(() =>
				selectBudgetTarget({
					offers: [{ ...third, estimatedMonthlyCostMicros: value }],
					budgetCeilingMicros: 5,
				}),
			).toThrow(TypeError);
		},
	);
});
