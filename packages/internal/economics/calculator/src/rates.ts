import type { MeterRate } from "./_generated/cue/data_models/types.js";
import {
	addDecimal,
	compareDecimal,
	type Decimal,
	divideDecimal,
	maxDecimal,
	minDecimal,
	multiplyDecimal,
	parseDecimal,
	roundDecimalToMultiple,
	subtractDecimal,
	DECIMAL_ZERO as zero,
} from "./decimal.js";
import { inBand } from "./kernel.js";

export function amount(text: string): Decimal {
	const parsed = parseDecimal(text);
	if (!parsed || parsed.coefficient < 0n)
		throw new RangeError("invalid nonnegative amount");
	return parsed;
}

export function packageCost(
	quantity: Decimal,
	size: Decimal,
	price: Decimal,
	mode: "ceil" | "floor" | "half-up",
) {
	const rounded = roundDecimalToMultiple(quantity, size, mode);
	if (!rounded) return undefined;
	const packages = divideDecimal(rounded, size);
	return packages && multiplyDecimal(packages, price);
}

export function bandCost(
	mode: "graduated" | "volume",
	quantity: Decimal,
	from: Decimal,
	to: Decimal | undefined,
	flat: Decimal,
	unit: Decimal,
) {
	if (mode === "volume") {
		if (
			!inBand(
				BigInt(compareDecimal(quantity, from)),
				to ? BigInt(compareDecimal(quantity, to)) : -1n,
			)
		)
			return undefined;
		return addDecimal(flat, multiplyDecimal(quantity, unit));
	}
	const upper = to ? minDecimal(quantity, to) : quantity;
	const covered = maxDecimal(subtractDecimal(upper, from), zero);
	return covered.coefficient === 0n
		? zero
		: addDecimal(flat, multiplyDecimal(covered, unit));
}

function unitPrice(price: Decimal, per: Decimal) {
	let numerator = price.coefficient * 10n ** BigInt(per.scale);
	let scale = price.scale;
	let remainder = numerator % per.coefficient;
	while (remainder !== 0n && scale < 512) {
		numerator *= 10n;
		scale++;
		remainder = numerator % per.coefficient;
	}
	const unit = { coefficient: numerator / per.coefficient, scale };
	if (compareDecimal(multiplyDecimal(unit, per), price) !== 0)
		throw new RangeError("unit price needs an exact decimal representation");
	return unit;
}

export function incrementalRate(rate: MeterRate, quantity: Decimal) {
	const before = amount(rate.baseline);
	const after = addDecimal(before, quantity);
	const per = amount(rate.per);
	const bands = rate.bands.map((b) => ({
		from: amount(b.from),
		flat: amount(b.flat),
		price: amount(b.price),
	}));
	if (per.coefficient === 0n || bands[0]?.from.coefficient !== 0n)
		throw new RangeError("expected positive rate basis and first band at zero");
	if (rate.mode === "package") {
		const band = bands[0];
		if (bands.length !== 1 || band.flat.coefficient !== 0n)
			throw new RangeError("package requires a single price");
		const start = packageCost(before, per, band.price, "ceil");
		const end = packageCost(after, per, band.price, "ceil");
		if (!start || !end) throw new RangeError("invalid package size");
		return subtractDecimal(end, start);
	}
	let result = zero;
	for (const [i, band] of bands.entries()) {
		const to = bands[i + 1]?.from;
		if (to && compareDecimal(to, band.from) <= 0)
			throw new RangeError("bands must be strictly increasing");
		const price = unitPrice(band.price, per);
		const next =
			bandCost(rate.mode, after, band.from, to, band.flat, price) ?? zero;
		const previous =
			bandCost(rate.mode, before, band.from, to, band.flat, price) ?? zero;
		result = addDecimal(result, subtractDecimal(next, previous));
	}
	return result;
}
