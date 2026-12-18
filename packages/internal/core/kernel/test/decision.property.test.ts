import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
	allowed,
	conjunction,
	type Decision,
	denied,
	evaluateObligation,
	isAllowed,
	type ObligationOutcome,
	reconcileEntries,
	undetermined,
	type Verdict,
} from "../src/decision.js";

const CHECK = { seed: 1216, numRuns: 400 };
const WHEN_EMPTY = undetermined("no obligations");

const reason = fc.constantFrom("a", "b", "c", "d");
const decision: fc.Arbitrary<Decision> = fc.oneof(
	fc.array(reason, { maxLength: 2 }).map((reasons) => allowed(...reasons)),
	reason.map((text) => denied(text)),
	reason.map((text) => undetermined(text)),
);
const outcome: fc.Arbitrary<ObligationOutcome> = fc.oneof(
	decision,
	reason.map((text) => new Error(text)),
);
const outcomes = fc.array(outcome, { maxLength: 8 });
const nonEmptyOutcomes = fc.array(outcome, { minLength: 1, maxLength: 8 });
const permuted = outcomes.chain((list) =>
	fc
		.shuffledSubarray(list, { minLength: list.length, maxLength: list.length })
		.map((shuffled) => [list, shuffled] as const),
);

function referenceVerdict(list: readonly ObligationOutcome[]): Verdict {
	const verdicts = list.map((entry) =>
		entry instanceof Error ? "unknown" : entry.verdict,
	);
	if (verdicts.length === 0) return WHEN_EMPTY.verdict;
	if (verdicts.includes("deny")) return "deny";
	if (verdicts.includes("unknown")) return "unknown";
	return "allow";
}

describe("conjunction", () => {
	it("equals the reference conjunction for any obligations", () => {
		fc.assert(
			fc.property(outcomes, (list) => {
				expect(conjunction(list, WHEN_EMPTY).verdict).toBe(
					referenceVerdict(list),
				);
			}),
			CHECK,
		);
	});

	it("is allowed only when every obligation is allowed", () => {
		fc.assert(
			fc.property(nonEmptyOutcomes, (list) => {
				const everyAllowed = list.every(
					(entry) => !(entry instanceof Error) && isAllowed(entry),
				);
				expect(isAllowed(conjunction(list, WHEN_EMPTY))).toBe(everyAllowed);
			}),
			CHECK,
		);
	});

	it("does not depend on order", () => {
		fc.assert(
			fc.property(permuted, ([list, shuffled]) => {
				expect(conjunction(shuffled, WHEN_EMPTY)).toEqual(
					conjunction(list, WHEN_EMPTY),
				);
			}),
			CHECK,
		);
	});

	it("ignores duplicated obligations", () => {
		fc.assert(
			fc.property(outcomes, (list) => {
				expect(conjunction([...list, ...list], WHEN_EMPTY)).toEqual(
					conjunction(list, WHEN_EMPTY),
				);
			}),
			CHECK,
		);
	});

	it("is associative over nested obligation sets", () => {
		fc.assert(
			fc.property(nonEmptyOutcomes, nonEmptyOutcomes, (left, right) => {
				const nested = conjunction(
					[conjunction(left, WHEN_EMPTY), conjunction(right, WHEN_EMPTY)],
					WHEN_EMPTY,
				);
				expect(nested).toEqual(conjunction([...left, ...right], WHEN_EMPTY));
			}),
			CHECK,
		);
	});

	it("treats a bare allow as identity and a deny as absorbing", () => {
		fc.assert(
			fc.property(nonEmptyOutcomes, reason, (list, text) => {
				expect(conjunction([...list, allowed()], WHEN_EMPTY)).toEqual(
					conjunction(list, WHEN_EMPTY),
				);
				expect(conjunction([...list, denied(text)], WHEN_EMPTY).verdict).toBe(
					"deny",
				);
			}),
			CHECK,
		);
	});

	it("returns the explicit decision for an empty obligation set", () => {
		expect(conjunction([], WHEN_EMPTY)).toBe(WHEN_EMPTY);
		expect(conjunction([], denied("nothing to check"))).toEqual(
			denied("nothing to check"),
		);
	});
});

describe("evaluateObligation", () => {
	it("turns a thrown evaluation into unknown, never allow", () => {
		const result = evaluateObligation(() => {
			throw new Error("rule store offline");
		});
		expect(result).toEqual(
			undetermined("evaluation failed: rule store offline"),
		);
	});
});

describe("reconcileEntries", () => {
	const amount = fc.integer({ min: -1_000_000, max: 1_000_000 });
	const entry = fc.record({
		key: fc.constantFrom("x", "y", "z"),
		expected: amount,
		observed: amount,
		tolerance: fc.integer({ min: 0, max: 1_000 }),
	});

	it("reconciles only when every entry is within its own tolerance", () => {
		fc.assert(
			fc.property(fc.array(entry, { minLength: 1, maxLength: 6 }), (list) => {
				const withinEach = list.every(
					(item) => Math.abs(item.observed - item.expected) <= item.tolerance,
				);
				expect(isAllowed(reconcileEntries(list, WHEN_EMPTY))).toBe(withinEach);
			}),
			CHECK,
		);
	});

	it("does not let opposite variances cancel out", () => {
		const result = reconcileEntries(
			[
				{ key: "over", expected: 100, observed: 150, tolerance: 0 },
				{ key: "under", expected: 100, observed: 50, tolerance: 0 },
			],
			WHEN_EMPTY,
		);
		expect(result.verdict).toBe("deny");
		expect(result.reasons).toHaveLength(2);
	});

	it("refuses amounts that cannot be compared", () => {
		expect(
			reconcileEntries(
				[{ key: "nan", expected: Number.NaN, observed: 1, tolerance: 0 }],
				WHEN_EMPTY,
			).verdict,
		).toBe("unknown");
	});
});
