import {
	addDecimal,
	DECIMAL_ZERO,
	type Decimal,
	type Money,
	parseDecimal,
	parseUtc,
	type QuoteScenario,
	type QuoteVector,
} from "@hobo/economics-pricing";

export interface RankingEvidence {
	incrementalBilled: Money;
	billedDecimal: Decimal;
	wasteTotal: Decimal;
	earliestExpiry: number;
	tenantId: string;
}

export function rankingEvidence(
	quote: QuoteVector,
	scenario: QuoteScenario,
): RankingEvidence | undefined {
	const state = scenario.state;
	const billed = quote.incremental?.billed;
	if (
		state?.completeness !== "complete" ||
		quote.eligibility?.eligible !== true ||
		quote.unpriced.length > 0 ||
		billed === undefined ||
		!/^[A-Z]{3}$/.test(billed.currency)
	)
		return undefined;
	const billedDecimal = parseDecimal(billed.decimal);
	if (billedDecimal === undefined) return undefined;

	const at = Date.parse(scenario.at);
	const horizon = Date.parse(scenario.horizon);
	let wasteTotal = DECIMAL_ZERO;
	let earliestExpiry = Number.POSITIVE_INFINITY;
	for (const waste of quote.projectedWaste) {
		const amount = waste.amount?.value;
		if (amount?.case !== "money" || amount.value.currency !== billed.currency)
			return undefined;
		const unused = parseDecimal(amount.value.decimal);
		if (unused === undefined || unused.coefficient < 0n) return undefined;
		let start: number;
		let end: number;
		try {
			start = parseUtc(waste.bucketStart, "projectedWaste.bucketStart");
			end = parseUtc(waste.bucketEnd, "projectedWaste.bucketEnd");
		} catch {
			return undefined;
		}
		if (start > at || end <= at || end < horizon) return undefined;
		wasteTotal = addDecimal(wasteTotal, unused);
		earliestExpiry = Math.min(earliestExpiry, end);
	}
	return {
		incrementalBilled: billed,
		billedDecimal,
		wasteTotal,
		earliestExpiry,
		tenantId: state.tenantId,
	};
}
