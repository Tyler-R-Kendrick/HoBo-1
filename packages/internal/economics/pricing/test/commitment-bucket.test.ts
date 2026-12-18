import { describe, expect, it } from "vitest";
import { quoteScenario } from "../src/quote.js";
import { isQuoteVector } from "../src/types.js";
import {
	commitmentState,
	makeScenario,
	perUnitCharge,
	rehashScenario,
	usage,
	workload,
} from "./fixtures.js";

function scenarioAt(
	at: string,
	horizon: string,
	interval: string,
	anchor: string,
) {
	const scenario = makeScenario({
		charges: [perUnitCharge("usage", "minute", "1")],
		candidate: [workload("agreement-a", [usage("minute", "10", "minute")])],
		allowances: [],
		commitments: [commitmentState()],
	});
	const state = scenario.state;
	const period = state?.agreements[0]?.billingPeriod;
	const commitment = state?.commitments[0]?.commitment;
	if (!state || !period || !commitment)
		throw new Error("missing commitment fixture");
	scenario.at = at;
	scenario.horizon = horizon;
	state.asOf = at;
	period.anchor = anchor;
	if (interval === "hour") commitment.bucketGranularity = "hour";
	else period.interval = interval;
	return rehashScenario(scenario);
}

describe("commitment balance buckets", () => {
	it.each([
		[
			"hour",
			"2026-01-01T00:00:00Z",
			"2026-01-01T23:59:59Z",
			"2026-01-01T23:00:00Z",
			"2026-01-02T00:00:00Z",
		],
		[
			"daily",
			"2025-01-01T06:00:00Z",
			"2026-02-02T05:00:00Z",
			"2026-02-01T06:00:00Z",
			"2026-02-02T06:00:00Z",
		],
		[
			"weekly",
			"2026-01-02T06:00:00Z",
			"2026-01-01T08:00:00Z",
			"2025-12-26T06:00:00Z",
			"2026-01-02T06:00:00Z",
		],
		[
			"monthly",
			"2025-01-31T06:00:00Z",
			"2026-02-28T05:59:59Z",
			"2026-01-31T06:00:00Z",
			"2026-02-28T06:00:00Z",
		],
		[
			"monthly",
			"2025-01-31T06:00:00Z",
			"2026-02-28T06:00:00Z",
			"2026-02-28T06:00:00Z",
			"2026-03-31T06:00:00Z",
		],
		[
			"yearly",
			"2024-02-29T06:00:00Z",
			"2026-02-28T05:59:59Z",
			"2025-02-28T06:00:00Z",
			"2026-02-28T06:00:00Z",
		],
	])(
		"%s balance at %s / %s has evidenced UTC bounds",
		(interval, anchor, at, start, end) => {
			const result = quoteScenario(scenarioAt(at, at, interval, anchor));
			expect(result).toMatchObject({
				projectedWaste: [
					{
						bucketStart: new Date(start).toISOString(),
						bucketEnd: new Date(end).toISOString(),
					},
				],
			});
		},
	);

	it("accepts an action ending at the boundary and refuses crossing into the next balance", () => {
		const scenario = scenarioAt(
			"2026-01-01T00:59:59Z",
			"2026-01-01T01:00:00Z",
			"hour",
			"2026-01-01T00:00:00Z",
		);
		expect(isQuoteVector(quoteScenario(scenario))).toBe(true);
		scenario.horizon = "2026-01-01T01:00:00.001Z";
		expect(quoteScenario(scenario)).toMatchObject({
			code: "PRICING_MODEL_UNSUPPORTED",
		});
		scenario.at = scenario.horizon;
		expect(quoteScenario(scenario)).toMatchObject({
			code: "STALE_OBSERVATION",
		});
	});

	it.each([
		"2026-02-30T00:00:00Z",
		"2026-01-01T24:00:00Z",
		"2026-01-01T00:00:00.0001Z",
	])("refuses an unrepresentable billing calendar anchor %s", (anchor) => {
		const scenario = scenarioAt(
			"2026-03-01T00:00:00Z",
			"2026-03-01T00:00:00Z",
			"monthly",
			anchor,
		);
		expect(quoteScenario(scenario)).toMatchObject({
			code: "INVALID_PRICING_INPUT",
		});
	});
	it("accepts equivalent UTC precision with trailing zeros", () => {
		const scenario = scenarioAt(
			"2026-01-01T00:00:00.000000Z",
			"2026-01-01T00:30:00.001000Z",
			"monthly",
			"2026-01-01T00:00:00.000Z",
		);
		expect(isQuoteVector(quoteScenario(scenario))).toBe(true);
	});

	it("refuses a shared balance when its agreements identify different open buckets", () => {
		const scenario = scenarioAt(
			"2026-01-20T00:00:00Z",
			"2026-01-21T00:00:00Z",
			"monthly",
			"2025-01-01T00:00:00Z",
		);
		const state = scenario.state;
		const first = state?.agreements[0];
		if (!state || !first?.billingPeriod) throw new Error("missing agreement");
		state.agreements.push({
			...first,
			id: "second",
			billingPeriod: { ...first.billingPeriod, anchor: "2025-01-15T00:00:00Z" },
		});
		expect(quoteScenario(rehashScenario(scenario))).toMatchObject({
			code: "INCOMPLETE_FINANCIAL_STATE",
		});
	});
});
