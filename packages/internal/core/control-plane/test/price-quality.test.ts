import { describe, expect, it } from "vitest";

import {
	assessCostObjective,
	classifyPriceQuality,
	compareCatalogDecimals,
	type PricedCandidate,
} from "../src/planner/price-quality.js";

function candidate(
	id: string,
	marginalPrice: string,
	overrides: Partial<PricedCandidate> = {},
): PricedCandidate {
	return {
		id,
		cost: { sku: id, unit: "hour", marginalPrice },
		...overrides,
	};
}

describe("classifyPriceQuality", () => {
	it("calls a real price priced", () => {
		expect(
			classifyPriceQuality({ sku: "s", unit: "hour", marginalPrice: "0.0123" }),
		).toBe("priced");
	});

	it('calls the repo-wide "0" default unpriced, not free', () => {
		expect(
			classifyPriceQuality({ sku: "s", unit: "hour", marginalPrice: "0" }),
		).toBe("unpriced");
	});

	it("calls an empty price unpriced", () => {
		expect(
			classifyPriceQuality({ sku: "s", unit: "hour", marginalPrice: "" }),
		).toBe("unpriced");
	});

	it("calls a non-numeric price unparseable rather than unpriced", () => {
		expect(
			classifyPriceQuality({ sku: "s", unit: "hour", marginalPrice: "cheap" }),
		).toBe("unparseable");
	});

	it("calls a negative price unparseable", () => {
		expect(
			classifyPriceQuality({ sku: "s", unit: "hour", marginalPrice: "-1" }),
		).toBe("unparseable");
	});

	it("treats a genuinely free offering as priced when it says so", () => {
		expect(
			classifyPriceQuality({
				sku: "s",
				unit: "hour",
				marginalPrice: "0",
				pricingStatus: "verified-zero",
			}),
		).toBe("priced");
	});

	it("does not treat a positive value that underflows a number as verified zero", () => {
		const cost = {
			sku: "s",
			unit: "hour",
			marginalPrice: `0.${"0".repeat(500)}1`,
		};
		expect(classifyPriceQuality(cost)).toBe("unparseable");
		expect(
			classifyPriceQuality({ ...cost, pricingStatus: "verified-zero" }),
		).toBe("unparseable");
	});

	it("uses the same canonical decimal syntax as broker placement", () => {
		for (const marginalPrice of [" 1", "1e2", ".5", "01", "1."])
			expect(
				classifyPriceQuality({ sku: "s", unit: "hour", marginalPrice }),
			).toBe("unparseable");
	});

	it("rejects an unrecognized pricing status", () => {
		expect(
			classifyPriceQuality({
				sku: "s",
				unit: "hour",
				marginalPrice: "1",
				pricingStatus: "unexpected" as never,
			}),
		).toBe("unparseable");
	});

	it("treats an unknown price unit as unavailable", () => {
		expect(
			classifyPriceQuality({
				sku: "s",
				unit: "unknown",
				marginalPrice: "1",
				pricingStatus: "estimate",
			}),
		).toBe("unpriced");
	});

	it.each(["unknown", " UNKNOWN ", "\tUnKnOwN\n"])(
		"treats the unit %j as unavailable regardless of zero evidence",
		(unit) => {
			for (const cost of [
				{ marginalPrice: "1", pricingStatus: "estimate" as const },
				{ marginalPrice: "0", pricingStatus: "verified-zero" as const },
			])
				expect(classifyPriceQuality({ sku: "s", unit, ...cost })).toBe(
					"unpriced",
				);
		},
	);

	it("rejects oversized units even when pricing is explicitly unknown", () => {
		expect(
			classifyPriceQuality({
				sku: "s",
				unit: "x".repeat(129),
				marginalPrice: "",
				pricingStatus: "unknown",
			}),
		).toBe("unparseable");
	});

	it("treats a missing SKU as unavailable", () => {
		expect(
			classifyPriceQuality({
				sku: "",
				unit: "hour",
				marginalPrice: "1",
				pricingStatus: "estimate",
			}),
		).toBe("unpriced");
	});

	it("bounds catalog decimal strings to 128 characters", () => {
		const cost = {
			sku: "s",
			unit: "hour",
			marginalPrice: `0.${"1".repeat(126)}`,
		};
		expect(classifyPriceQuality(cost)).toBe("priced");
		expect(
			classifyPriceQuality({
				...cost,
				marginalPrice: `${cost.marginalPrice}1`,
			}),
		).toBe("unparseable");
	});
});

describe("bounded decimal comparison", () => {
	it("agrees with exact integer tenths across the finite range and equivalent spellings", () => {
		for (let left = 0; left <= 30; left++) {
			for (let right = 0; right <= 30; right++) {
				const lhs = `${Math.floor(left / 10)}.${left % 10}`;
				const rhs = `${Math.floor(right / 10)}.${right % 10}0`;
				expect(compareCatalogDecimals(lhs, rhs)).toBe(Math.sign(left - right));
			}
		}
		expect(compareCatalogDecimals("1", "1.000")).toBe(0);
		expect(
			compareCatalogDecimals("1.00000000000000001", "1.00000000000000000"),
		).toBe(1);
		expect(compareCatalogDecimals("01", "1")).toBeUndefined();
	});
});

describe("assessCostObjective", () => {
	it("is claimable when every candidate is priced", () => {
		const verdict = assessCostObjective({
			objective: "min-cost",
			candidates: [candidate("a", "0.10"), candidate("b", "0.20")],
		});
		expect(verdict.claimable).toBe(true);
		expect(verdict.unpriced).toEqual([]);
	});

	it("is not claimable when any candidate is unpriced", () => {
		const verdict = assessCostObjective({
			objective: "min-cost",
			candidates: [candidate("a", "0.10"), candidate("b", "0")],
		});
		expect(verdict.claimable).toBe(false);
		expect(verdict.unpriced).toEqual(["b"]);
		expect(verdict.reason).toBe("unpriced-candidates");
	});

	it("names every unpriced candidate, sorted", () => {
		const verdict = assessCostObjective({
			objective: "min-cost",
			candidates: [
				candidate("z", "0"),
				candidate("a", "0"),
				candidate("m", "1"),
			],
		});
		expect(verdict.unpriced).toEqual(["a", "z"]);
	});

	it("reports unparseable candidates separately from unpriced ones", () => {
		const verdict = assessCostObjective({
			objective: "min-cost",
			candidates: [candidate("a", "0.10"), candidate("b", "cheap")],
		});
		expect(verdict.unparseable).toEqual(["b"]);
		expect(verdict.unpriced).toEqual([]);
		expect(verdict.reason).toBe("unparseable-prices");
	});

	it("prefers the unparseable reason, since it is a fixable defect", () => {
		const verdict = assessCostObjective({
			objective: "min-cost",
			candidates: [candidate("a", "0"), candidate("b", "cheap")],
		});
		expect(verdict.reason).toBe("unparseable-prices");
	});

	it("is claimable for a non-cost objective regardless of prices", () => {
		const verdict = assessCostObjective({
			objective: "latency",
			candidates: [candidate("a", "0"), candidate("b", "cheap")],
		});
		expect(verdict.claimable).toBe(true);
		expect(verdict.reason).toBeUndefined();
	});

	it("refuses a cheapest-placement claim for an unsupported objective", () => {
		expect(
			assessCostObjective({
				objective: "cost",
				candidates: [candidate("a", "1")],
			}),
		).toMatchObject({ claimable: false, reason: "unsupported-objective" });
	});

	it("is not claimable with no candidates at all", () => {
		const verdict = assessCostObjective({
			objective: "min-cost",
			candidates: [],
		});
		expect(verdict.claimable).toBe(false);
		expect(verdict.reason).toBe("no-candidates");
	});

	it("counts how much of the candidate set could be priced", () => {
		const verdict = assessCostObjective({
			objective: "min-cost",
			candidates: [
				candidate("a", "0.10"),
				candidate("b", "0.20"),
				candidate("c", "0"),
				candidate("d", "0"),
			],
		});
		expect(verdict.coverage).toBeCloseTo(0.5, 5);
	});

	it("reports full coverage when every candidate is priced", () => {
		expect(
			assessCostObjective({
				objective: "min-cost",
				candidates: [candidate("a", "0.10")],
			}).coverage,
		).toBe(1);
	});

	it("reports zero coverage for an empty candidate set", () => {
		expect(
			assessCostObjective({ objective: "min-cost", candidates: [] }).coverage,
		).toBe(0);
	});

	it("is a pure function of its input", () => {
		const input = {
			objective: "min-cost",
			candidates: [candidate("a", "0.10"), candidate("b", "0")],
		};
		expect(assessCostObjective(input)).toEqual(assessCostObjective(input));
	});

	it("does not mutate its input", () => {
		const input = {
			objective: "min-cost",
			candidates: [candidate("z", "0"), candidate("a", "0")],
		};
		const before = structuredClone(input);
		assessCostObjective(input);
		expect(input).toEqual(before);
	});
});
