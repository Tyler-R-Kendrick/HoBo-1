import { parseComparisonRequest } from "./_generated/cue/data_models/parse.js";
import type {
	Adjustment,
	ComparisonRequest,
	ProviderOffer,
} from "./_generated/cue/data_models/types.js";
import {
	addDecimal,
	compareDecimal,
	type Decimal,
	formatDecimal,
	multiplyDecimal,
	parseDecimal,
} from "./decimal.js";
import { accrue, active, amounts, fund } from "./funding.js";
import { adjust as applyAdjustment } from "./interpreter.js";
import { amount, incrementalRate } from "./rates.js";
import { convertUnits } from "./settlement.js";

function adjust(
	value: Decimal,
	steps: readonly Adjustment[] | undefined,
	usage: Map<string, Decimal>,
	at: number,
) {
	for (const step of steps ?? []) {
		if (!active(step, at)) continue;
		if (step.dimension !== undefined) {
			const measured = usage.get(step.dimension);
			if (!measured || step.threshold === undefined)
				throw new RangeError("missing adjustment condition");
			if (compareDecimal(measured, amount(step.threshold)) < 0) continue;
		} else if (step.threshold !== undefined)
			throw new RangeError("threshold requires a dimension");
		const low = amount(step.minimum);
		const high = amount(step.maximum ?? "0");
		if (step.maximum !== undefined && compareDecimal(low, high) > 0)
			throw new RangeError("inverted adjustment limits");
		value = applyAdjustment(
			multiplyDecimal(value, amount(step.factor)),
			false,
			amount("1"),
			amount(step.deduction),
			true,
			low,
			step.maximum !== undefined,
			high,
		);
	}
	return value;
}

function estimate(
	request: ComparisonRequest,
	offer: ProviderOffer,
	usage: Map<string, Decimal>,
) {
	const state = { id: offer.id, currency: offer.currency };
	const rates = new Map(offer.rates.map((r) => [r.dimension, r]));
	if (rates.size !== offer.rates.length)
		throw new RangeError("duplicate rate dimension");
	let cash = amount(offer.fixed);
	const assets = new Map<string, Decimal>();
	const lines = [];
	for (const item of request.usage) {
		const rate = rates.get(item.dimension);
		const converted = rate && convertUnits(item.quantity, item.unit, rate.unit);
		if (!rate || converted === undefined)
			return {
				...state,
				status: "unpriced",
				dimension: item.dimension,
			} as const;
		const cost = incrementalRate(rate, amount(converted));
		const delta = adjust(cost, rate.adjustments, usage, request.at);
		if (rate.settlement === "cash") cash = addDecimal(cash, delta);
		else accrue(assets, rate.settlement, delta);
		lines.push({
			dimension: item.dimension,
			settlement: rate.settlement,
			amount: formatDecimal(delta),
		});
	}
	if (Array.from(assets.values()).some((v) => v.coefficient < 0n))
		return { ...state, status: "credit-refund-unsupported" } as const;
	const funded = fund(assets, offer, request.at);
	if (funded.status !== "funded")
		return { ...state, status: funded.status } as const;
	const total = adjust(
		addDecimal(cash, funded.cash),
		offer.adjustments,
		usage,
		request.at,
	);
	return {
		...state,
		status: "estimated",
		cash: formatDecimal(total),
		usage: amounts(assets),
		remaining: funded.remaining,
		fixed: offer.fixed,
		lines,
		purchases: funded.purchases,
		withinBudget:
			request.budget === undefined ||
			compareDecimal(total, amount(request.budget)) <= 0,
	} as const;
}

export function compareProviders(input: ComparisonRequest) {
	const request = parseComparisonRequest(input);
	const usage = new Map(
		request.usage.map((item) => [item.dimension, amount(item.quantity)]),
	);
	if (usage.size !== request.usage.length)
		throw new RangeError("aggregate each dimension once");
	if (new Set(request.offers.map((x) => x.id)).size !== request.offers.length)
		throw new RangeError("duplicate offer");
	if (new Set(request.offers.map((x) => x.currency)).size !== 1)
		throw new RangeError("incomparable currencies");
	return request.offers
		.map((offer) => estimate(request, offer, usage))
		.sort((a, b) => {
			if (a.status === "estimated" && b.status === "estimated") {
				const cost = compareDecimal(signed(a.cash), signed(b.cash));
				if (cost) return cost;
			} else if (a.status === "estimated") return -1;
			else if (b.status === "estimated") return 1;
			return a.id < b.id ? -1 : a.id > b.id ? 1 : 0;
		});
}
function signed(value: string) {
	const decimal = parseDecimal(value);
	if (!decimal) throw new RangeError("invalid comparison cost");
	return decimal;
}
