import {
	addDecimal,
	type Decimal,
	divideDecimal,
	formatDecimal,
	maxDecimal,
	minDecimal,
	multiplyDecimal,
	parseDecimal,
	subtractDecimal,
	DECIMAL_ZERO as zero,
} from "./decimal.js";

export function difference(
	candidate: Decimal,
	baseline: Decimal,
	clamp = false,
) {
	const delta = subtractDecimal(candidate, baseline);
	return clamp ? maxDecimal(delta, zero) : delta;
}

export function prorate(
	consumed: Decimal,
	acquisition: Decimal,
	face: Decimal,
) {
	return divideDecimal(multiplyDecimal(consumed, acquisition), face);
}

export function settle(
	line: { billed: Decimal; effective: Decimal; dueNow: Decimal },
	available: Decimal,
	basis = zero,
) {
	const consumed = minDecimal(line.billed, available);
	return {
		consumed,
		remaining: subtractDecimal(available, consumed),
		billed: subtractDecimal(line.billed, consumed),
		effective: addDecimal(subtractDecimal(line.effective, consumed), basis),
		dueNow: difference(line.dueNow, consumed, true),
	};
}
const EXPLICIT_CONVERSIONS = [
	["GB", "byte", "1000000000"],
	["GiB", "byte", "1073741824"],
	["MB", "byte", "1000000"],
	["MiB", "byte", "1048576"],
	["GB", "GiB", "0.931322574615478515625"],
	["GiB", "GB", "1.073741824"],
	["minute", "second", "60"],
	["hour", "second", "3600"],
	["hour", "minute", "60"],
	["MTok", "token", "1000000"],
	["token", "MTok", "0.000001"],
	["kTok", "token", "1000"],
	["token", "kTok", "0.001"],
] as const;
export function convertUnits(value: string, source: string, target: string) {
	const quantity = parseDecimal(value);
	if (
		!quantity ||
		!source ||
		!target ||
		source.includes("->") ||
		target.includes("->")
	)
		return undefined;
	if (source === target) return formatDecimal(quantity);
	const factor = parseDecimal(
		EXPLICIT_CONVERSIONS.find(
			([from, to]) => from === source && to === target,
		)?.[2] ?? "",
	);
	return factor && formatDecimal(multiplyDecimal(quantity, factor));
}
