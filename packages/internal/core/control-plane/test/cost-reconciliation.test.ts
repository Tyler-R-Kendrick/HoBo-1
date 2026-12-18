import { describe, expect, it } from "vitest";

import {
	type ActualCost,
	type CostReconciliationInput,
	type EstimatedCost,
	reconcileCost,
} from "../src/projections/cost-reconciliation.js";

function estimate(
	resource: string,
	minorUnits: number,
	overrides: Partial<EstimatedCost> = {},
): EstimatedCost {
	return { resource, minorUnits, ...overrides };
}

function actual(
	resource: string,
	minorUnits: number,
	overrides: Partial<ActualCost> = {},
): ActualCost {
	return { resource, minorUnits, ...overrides };
}

function inputs(
	overrides: Partial<CostReconciliationInput> = {},
): CostReconciliationInput {
	return {
		deploymentId: "d1",
		currency: "USD",
		estimatePeriodMs: 30 * 24 * 60 * 60 * 1000,
		observedWindowMs: 30 * 24 * 60 * 60 * 1000,
		estimated: [estimate("web", 10_000)],
		actual: [actual("web", 10_000)],
		...overrides,
	};
}

describe("an estimate that held", () => {
	it("reports zero variance when actuals match", () => {
		const report = reconcileCost(inputs());
		expect(report.status).toBe("reconciled");
		expect(report.totals.varianceMinorUnits).toBe(0);
		expect(report.findings).toEqual([]);
	});

	it("carries both totals so the report can be checked against the invoice", () => {
		const report = reconcileCost(
			inputs({
				estimated: [estimate("web", 10_000), estimate("db", 5_000)],
				actual: [actual("web", 10_000), actual("db", 5_000)],
			}),
		);
		expect(report.totals.estimatedMinorUnits).toBe(15_000);
		expect(report.totals.actualMinorUnits).toBe(15_000);
	});
});

describe("variance", () => {
	it("reports an overspend as a positive variance", () => {
		const report = reconcileCost(inputs({ actual: [actual("web", 13_000)] }));
		expect(report.totals.varianceMinorUnits).toBe(3_000);
		expect(report.status).toBe("over");
	});

	it("reports an underspend as a negative variance", () => {
		const report = reconcileCost(inputs({ actual: [actual("web", 7_000)] }));
		expect(report.totals.varianceMinorUnits).toBe(-3_000);
		expect(report.status).toBe("under");
	});

	it("does not net opposite out-of-tolerance variances into a reconciliation", () => {
		const report = reconcileCost(
			inputs({
				estimated: [estimate("web", 10_000), estimate("db", 10_000)],
				actual: [actual("web", 14_000), actual("db", 6_000)],
			}),
		);
		expect(report.findings.map((f) => `${f.kind}:${f.resource}`)).toEqual([
			"variance:db",
			"variance:web",
		]);
		expect(report.status).toBe("mixed");
	});

	it("reports a net-positive mix of over and under lines as mixed, not over", () => {
		const report = reconcileCost(
			inputs({
				estimated: [estimate("web", 10_000), estimate("db", 10_000)],
				actual: [actual("web", 15_000), actual("db", 9_000)],
			}),
		);
		expect(report.status).toBe("mixed");
	});

	it("names the resource that diverged", () => {
		const report = reconcileCost(
			inputs({
				estimated: [estimate("web", 10_000), estimate("db", 5_000)],
				actual: [actual("web", 10_000), actual("db", 9_000)],
			}),
		);
		expect(report.findings.map((f) => `${f.kind}:${f.resource}`)).toEqual([
			"variance:db",
		]);
	});

	it("does not report a divergence inside the tolerance", () => {
		const report = reconcileCost(
			inputs({ actual: [actual("web", 10_050)], toleranceBasisPoints: 100 }),
		);
		expect(report.findings).toEqual([]);
		expect(report.status).toBe("reconciled");
	});

	it("reports a divergence just outside the tolerance", () => {
		const report = reconcileCost(
			inputs({ actual: [actual("web", 10_150)], toleranceBasisPoints: 100 }),
		);
		expect(report.findings).toHaveLength(1);
	});

	it("defaults to no tolerance, so an exact comparison is the default", () => {
		const report = reconcileCost(inputs({ actual: [actual("web", 10_001)] }));
		expect(report.findings).toHaveLength(1);
	});
});

describe("actuals with no estimate", () => {
	it("reports them rather than dropping them", () => {
		const report = reconcileCost(
			inputs({ actual: [actual("web", 10_000), actual("mystery", 4_000)] }),
		);
		expect(report.findings.map((f) => f.kind)).toEqual(["unestimated"]);
		expect(report.totals.actualMinorUnits).toBe(14_000);
		expect(report.status).toBe("over");
	});

	it("counts unestimated cost toward the total, not beside it", () => {
		const report = reconcileCost(
			inputs({ actual: [actual("web", 10_000), actual("mystery", 4_000)] }),
		);
		expect(report.totals.varianceMinorUnits).toBe(4_000);
		expect(report.totals.unestimatedMinorUnits).toBe(4_000);
	});
});

describe("estimates for resources that never materialized", () => {
	it("reports them separately rather than as an underspend", () => {
		const report = reconcileCost(
			inputs({
				estimated: [estimate("web", 10_000), estimate("ghost", 6_000)],
				actual: [actual("web", 10_000)],
			}),
		);
		expect(report.findings.map((f) => `${f.kind}:${f.resource}`)).toEqual([
			"unrealized:ghost",
		]);
		expect(report.totals.unrealizedMinorUnits).toBe(6_000);
	});

	it("excludes unrealized estimates from the variance", () => {
		const report = reconcileCost(
			inputs({
				estimated: [estimate("web", 10_000), estimate("ghost", 6_000)],
				actual: [actual("web", 10_000)],
			}),
		);
		expect(report.totals.varianceMinorUnits).toBe(0);
		expect(report.status).toBe("reconciled");
	});

	it("still counts them in the estimated total, which is what was promised", () => {
		const report = reconcileCost(
			inputs({
				estimated: [estimate("web", 10_000), estimate("ghost", 6_000)],
				actual: [actual("web", 10_000)],
			}),
		);
		expect(report.totals.estimatedMinorUnits).toBe(16_000);
	});
});

describe("the observed window", () => {
	it("refuses to compare a partial window against a full-period estimate", () => {
		const report = reconcileCost(
			inputs({
				observedWindowMs: 3 * 24 * 60 * 60 * 1000,
				actual: [actual("web", 1_000)],
			}),
		);
		expect(report.status).toBe("insufficient-window");
		expect(report.findings).toEqual([]);
	});

	it("still reports both totals when the window is short", () => {
		const report = reconcileCost(
			inputs({
				observedWindowMs: 3 * 24 * 60 * 60 * 1000,
				actual: [actual("web", 1_000)],
			}),
		);
		expect(report.totals.estimatedMinorUnits).toBe(10_000);
		expect(report.totals.actualMinorUnits).toBe(1_000);
		expect(report.totals.varianceMinorUnits).toBeUndefined();
	});

	it("compares when the window covers the estimate period", () => {
		const report = reconcileCost(inputs());
		expect(report.status).toBe("reconciled");
	});

	it("compares when the window exceeds the estimate period", () => {
		const report = reconcileCost(
			inputs({ observedWindowMs: 45 * 24 * 60 * 60 * 1000 }),
		);
		expect(report.status).not.toBe("insufficient-window");
	});

	it("reports coverage so a caller can say how complete the comparison is", () => {
		const report = reconcileCost(
			inputs({ observedWindowMs: 15 * 24 * 60 * 60 * 1000 }),
		);
		expect(report.coverage).toBeCloseTo(0.5, 5);
	});
});

describe("currency", () => {
	it("refuses to reconcile actuals in a different currency", () => {
		const report = reconcileCost(
			inputs({ actual: [actual("web", 10_000, { currency: "EUR" })] }),
		);
		expect(report.status).toBe("currency-mismatch");
		expect(report.totals.varianceMinorUnits).toBeUndefined();
	});

	it("accepts actuals that omit the currency, taking the report's", () => {
		expect(reconcileCost(inputs()).status).toBe("reconciled");
	});
});

describe("report shape", () => {
	it("orders findings by resource name so the report is stable", () => {
		const report = reconcileCost(
			inputs({
				estimated: [estimate("c", 100), estimate("a", 100)],
				actual: [actual("c", 200), actual("a", 200), actual("b", 50)],
			}),
		);
		expect(report.findings.map((f) => f.resource)).toEqual(["a", "b", "c"]);
	});

	it("carries the deployment id and currency", () => {
		const report = reconcileCost(inputs());
		expect(report.deploymentId).toBe("d1");
		expect(report.currency).toBe("USD");
	});

	it("gives each variance finding both sides and the difference", () => {
		const [finding] = reconcileCost(
			inputs({ actual: [actual("web", 12_500)] }),
		).findings;
		expect(finding).toMatchObject({
			kind: "variance",
			resource: "web",
			estimatedMinorUnits: 10_000,
			actualMinorUnits: 12_500,
			varianceMinorUnits: 2_500,
		});
	});

	it("is a pure function of its input", () => {
		const input = inputs({
			estimated: [estimate("web", 10_000), estimate("ghost", 500)],
			actual: [actual("web", 12_000), actual("extra", 300)],
		});
		expect(reconcileCost(input)).toEqual(reconcileCost(input));
	});

	it("does not mutate its input", () => {
		const input = inputs({
			estimated: [estimate("b", 1), estimate("a", 2)],
			actual: [actual("b", 3)],
		});
		const before = structuredClone(input);
		reconcileCost(input);
		expect(input).toEqual(before);
	});

	it("reconciles an empty deployment to zero rather than failing", () => {
		const report = reconcileCost(inputs({ estimated: [], actual: [] }));
		expect(report.status).toBe("reconciled");
		expect(report.totals).toMatchObject({
			estimatedMinorUnits: 0,
			actualMinorUnits: 0,
			varianceMinorUnits: 0,
		});
	});

	it("sums repeated actual lines for one resource", () => {
		const report = reconcileCost(
			inputs({ actual: [actual("web", 6_000), actual("web", 4_000)] }),
		);
		expect(report.totals.actualMinorUnits).toBe(10_000);
		expect(report.findings).toEqual([]);
	});
});

function evidence(start: number, net: number) {
	const scope = {
		deploymentId: "shop",
		currency: "USD",
		periodStartMs: start,
		periodEndMs: start + 30,
	};
	const provider = (provider: string) => ({ ...scope, provider });
	const charged = (id: string) => ({
		...provider(id),
		resource: "app",
		offerId: `offer-${id}`,
		usageId: `usage-${id}`,
		effectiveAtMs: start + 15,
		postedAtMs: start + 32,
	});
	const items = [
		{
			...charged("A"),
			category: "hosting" as const,
			lineId: "hosting",
			minorUnits: net,
		},
		{
			...charged("A"),
			category: "discount" as const,
			lineId: "credit",
			creditStartsAtMs: start,
			creditExpiresAtMs: start + 16,
			minorUnits: -100,
		},
		{
			...charged("B"),
			category: "transfer" as const,
			lineId: "transfer",
			minorUnits: 75,
		},
		{
			...charged("B"),
			category: "shared" as const,
			lineId: "allocated",
			minorUnits: 35,
		},
		{
			...charged("B"),
			category: "refund" as const,
			lineId: "refund",
			minorUnits: -10,
		},
		{
			...charged("B"),
			category: "overage" as const,
			lineId: "overage",
			minorUnits: 25,
		},
	];
	const expected = items.map((row) => ({
		...row,
		minorUnits: row.category === "hosting" ? 1000 : row.minorUnits,
	}));
	return {
		...scope,
		serviceLevel: "regional-sql",
		expected,
		meters: ["A", "B"].map((id) => ({
			...charged(id),
			measuredAtMs: start + 20,
			quantity: "42",
			unit: "requests",
		})),
		charges: items,
		statements: [
			{
				...provider("A"),
				minorUnits: net - 100,
				lineCount: 2,
				closedAtMs: start + 34,
			},
			{
				...provider("B"),
				minorUnits: 125,
				lineCount: 4,
				closedAtMs: start + 34,
			},
		],
	};
}

describe("placement period reconciliation", () => {
	it("joins the completed periods once, handles late invoice updates and attributes signed costs", () => {
		const baseline = evidence(0, 1500),
			period = evidence(30, 1200);
		const request = {
			period,
			baseline,
			asOfMs: 65,
			notifyAboveMinorUnits: 199,
		};
		const report = reconcileCost(request);
		expect(report).toMatchObject({
			complete: true,
			estimatedMinorUnits: 1025,
			actualMinorUnits: 1225,
			varianceMinorUnits: 200,
			savingsMinorUnits: 300,
			notify: true,
			unallocated: [],
		});
		expect(report.attribution.map((entry) => entry.category)).toEqual([
			"discount",
			"hosting",
			"shared",
			"overage",
			"refund",
			"transfer",
		]);
		expect(
			reconcileCost({
				...request,
				period: {
					...period,
					charges: period.charges.map((row) =>
						row.category === "transfer" ? { ...row, postedAtMs: 65 } : row,
					),
				},
			}),
		).toMatchObject({
			missing: ["outdated-invoice:B"],
			notify: false,
			savingsMinorUnits: null,
		});
		expect(report.contributors[0]).toMatchObject({ delta: 200 });
		expect(
			reconcileCost({
				...request,
				period: {
					...period,
					charges: [...period.charges, ...period.charges].reverse(),
				},
			}),
		).toEqual(report);
		expect(
			reconcileCost({ ...request, notifyAboveMinorUnits: 200 }).notify,
		).toBe(false);
		expect(reconcileCost({ ...request, asOfMs: 63 })).toMatchObject({
			complete: false,
			savingsMinorUnits: null,
			notify: false,
		});
		expect(
			reconcileCost({
				...request,
				period: {
					...period,
					charges: period.charges.map((c) =>
						c.category === "discount"
							? { ...c, creditExpiresAtMs: c.effectiveAtMs }
							: c,
					),
				},
			}),
		).toMatchObject({
			complete: false,
			unallocated: [{ reason: "credit-outside-grant", minorUnits: -100 }],
			savingsMinorUnits: null,
		});
		const service = period.expected.find((line) => line.category === "hosting");
		if (!service) throw new Error("missing offer");
		const withBackup = {
			...period,
			expected: [
				...period.expected,
				{ ...service, category: "backup" as const, minorUnits: 50 },
			],
		};
		expect(reconcileCost({ ...request, period: withBackup })).toMatchObject({
			complete: false,
			notify: false,
			savingsMinorUnits: null,
			varianceMinorUnits: null,
			missing: ['missing-charge:["A","offer-A","app","backup"]'],
		});
		const late = { ...period, charges: period.charges.slice(0, -1) };
		expect(reconcileCost({ ...request, period: late })).toMatchObject({
			complete: false,
			notify: false,
			savingsMinorUnits: null,
			varianceMinorUnits: null,
			missing: [
				"invoice-mismatch:B",
				'missing-charge:["B","offer-B","app","overage"]',
			],
		});
		expect(reconcileCost(request)).toEqual(report);
	});
	it("refuses duplicate disagreement and suppresses claims for incomplete or unequal evidence", () => {
		const period = evidence(30, 1200),
			baseline = evidence(0, 1500);
		const request = { period, baseline, asOfMs: 65 };
		const [first, ...rest] = period.charges;
		if (!first) throw new Error("missing fixture line");
		expect(() =>
			reconcileCost({
				...request,
				period: {
					...period,
					charges: [...period.charges, { ...first, minorUnits: 9 }],
				},
			}),
		).toThrow("Conflicting");
		expect(
			reconcileCost({
				...request,
				period: {
					...period,
					charges: [{ ...first, currency: "GBP" }, ...rest],
				},
			}),
		).toMatchObject({
			complete: false,
			unallocated: [
				{ reason: "out-of-scope", minorUnits: 1200, currency: "GBP" },
			],
			savingsMinorUnits: null,
		});
		expect(
			reconcileCost({ ...request, period: { ...period, meters: [] } })
				.unallocated,
		).toHaveLength(6);
		expect(
			reconcileCost({
				...request,
				baseline: { ...baseline, serviceLevel: "different" },
			}).savingsMinorUnits,
		).toBeNull();
		expect(
			reconcileCost({ ...request, period: { ...period, statements: [] } })
				.varianceMinorUnits,
		).toBeNull();
	});
});
