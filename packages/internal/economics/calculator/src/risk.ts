import type { CommercialRequest } from "./_generated/cue/data_models/types.js";
import {
	addDecimal as add,
	compareDecimal as cmp,
	type Decimal,
	divideDecimal,
	formatDecimal as fmt,
	decimalFromBigInt as integer,
	multiplyDecimal as mul,
	parseDecimal,
	DECIMAL_ZERO as zero,
} from "./decimal.js";
import type { journal } from "./journal.js";
import { ratioLess, tailShare } from "./kernel.js";
import { amount } from "./rates.js";

export type ScenarioResult = ReturnType<
	ReturnType<typeof journal>["finish"]
> & { id: string; probabilityBps: number };

export function signed(text: string) {
	const result = parseDecimal(text);
	if (!result) throw new RangeError("invalid scenario cost");
	return result;
}

function quotient(value: Decimal, divisor: Decimal) {
	const result = divideDecimal(value, divisor);
	if (!result) throw new RangeError("undefined risk ratio");
	return result;
}

function weight(value: Decimal, bps: number) {
	return mul(value, integer(BigInt(bps)));
}

export function assess(request: CommercialRequest, outcomes: ScenarioResult[]) {
	const costs = outcomes
		.map((o) => ({ ...o, cost: signed(o.cash) }))
		.sort((a, b) => cmp(b.cost, a.cost));
	const worst = costs[0]?.cost;
	if (!worst) throw new RangeError("empty distribution");
	const mass = 10000 - (request.confidenceBps ?? 9500);
	let breach = 0;
	let expected = zero;
	let units = zero;
	let tail = zero;
	let percentile = worst;
	let cumulative = 0;
	const budget =
		request.budget === undefined ? undefined : amount(request.budget);
	for (const outcome of costs) {
		const p = outcome.probabilityBps;
		if (budget && cmp(amount(outcome.exposure), budget) > 0) breach += p;
		expected = add(expected, weight(outcome.cost, p));
		units = add(units, weight(amount(outcome.units), p));
		if (cumulative <= mass) percentile = outcome.cost;
		tail = add(
			tail,
			weight(
				outcome.cost,
				Number(tailShare(BigInt(p), BigInt(cumulative), BigInt(mass))),
			),
		);
		cumulative += p;
	}
	if (breach > (request.breachBps ?? 0)) return undefined;
	if (request.objective === "unit" && units.coefficient === 0n)
		return undefined;
	const unit = units.coefficient === 0n ? undefined : quotient(expected, units);
	const vector = {
		expected,
		worst,
		tail,
		percentile,
		breach: integer(BigInt(breach)),
		unit: expected,
	};
	const score = vector[request.objective];
	return {
		vector,
		cost: scaled(score),
		units: scaled(units),
		risk: {
			expected: fmt(mul(expected, amount("0.0001"))),
			worst: fmt(worst),
			percentile: fmt(percentile),
			tail: fmt(quotient(tail, integer(BigInt(mass)))),
			breachBps: breach,
			perOutcome: unit && fmt(unit),
		},
	};
}

function scaled(value: Decimal) {
	if (value.scale > 512)
		throw new RangeError("commercial score precision exceeded");
	return value.coefficient * 10n ** BigInt(512 - value.scale);
}
type Assessment = NonNullable<ReturnType<typeof assess>>;
export function unitLess(a: Assessment, b: Assessment) {
	if (a.units <= 0n || b.units <= 0n)
		throw new RangeError("unit comparison requires positive outcomes");
	return ratioLess(
		scaled(a.vector.expected),
		a.units,
		scaled(b.vector.expected),
		b.units,
	);
}
