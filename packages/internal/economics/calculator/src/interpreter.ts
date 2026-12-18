import type { Posting } from "./_generated/cue/data_models/types.js";
import {
	addDecimal,
	compareDecimal,
	DECIMAL_ZERO,
	type Decimal,
	decimalFromBigInt,
	divideDecimal,
	maxDecimal,
	minDecimal,
	multiplyDecimal,
	negateDecimal,
	subtractDecimal,
} from "./decimal.js";

type Instruction = Readonly<{
	kind: Posting["kind"] | "begin" | "close" | "count" | "consume";
	key: string;
	amount: Decimal;
}>;

export function initial() {
	return {
		total: DECIMAL_ZERO,
		subtotal: DECIMAL_ZERO,
		peak: DECIMAL_ZERO,
		due: DECIMAL_ZERO,
		paid: new Map<string, Decimal>(),
		lines: new Map<string, Decimal>(),
		variables: new Map<string, Decimal>(),
		lots: new Map<string, Decimal>(),
		counts: new Map<string, Decimal>(),
	};
}
type Ledger = ReturnType<typeof initial>;
export function transition(s: Ledger, i: Instruction): Ledger {
	const cash = i.kind === "charge" || i.kind === "refund";
	const flow = i.kind === "refund" ? negateDecimal(i.amount) : i.amount;
	const balance = s.lots.get(i.key) ?? DECIMAL_ZERO;
	const spent = minDecimal(balance, s.due);
	return {
		total: cash ? addDecimal(s.total, flow) : s.total,
		subtotal:
			i.kind === "begin"
				? DECIMAL_ZERO
				: cash
					? addDecimal(s.subtotal, flow)
					: s.subtotal,
		peak: i.kind === "close" ? maxDecimal(s.peak, s.total) : s.peak,
		due:
			i.kind === "debit"
				? i.amount
				: i.kind === "consume"
					? subtractDecimal(s.due, spent)
					: s.due,
		paid: cash
			? new Map(s.paid).set(
					i.key,
					addDecimal(s.paid.get(i.key) ?? DECIMAL_ZERO, flow),
				)
			: s.paid,
		lines:
			i.kind === "begin"
				? new Map()
				: cash
					? new Map(s.lines).set(
							i.key,
							addDecimal(s.lines.get(i.key) ?? DECIMAL_ZERO, flow),
						)
					: s.lines,
		variables:
			i.kind === "set"
				? new Map(s.variables).set(i.key, i.amount)
				: s.variables,
		lots:
			i.kind === "credit"
				? new Map(s.lots).set(i.key, addDecimal(balance, i.amount))
				: i.kind === "consume"
					? new Map(s.lots).set(i.key, subtractDecimal(balance, spent))
					: s.lots,
		counts:
			i.kind === "count"
				? new Map(s.counts).set(
						i.key,
						addDecimal(
							s.counts.get(i.key) ?? DECIMAL_ZERO,
							decimalFromBigInt(1n),
						),
					)
				: s.counts,
	};
}
export function settled(s: Ledger) {
	return compareDecimal(s.due, DECIMAL_ZERO) === 0;
}
export function interpret(s: Ledger, program: readonly Instruction[]) {
	return program.reduce(transition, s);
}

export function adjust(
	gross: Decimal,
	divide: boolean,
	basis: Decimal,
	deduction: Decimal,
	hasFloor: boolean,
	low: Decimal,
	hasCap: boolean,
	high: Decimal,
) {
	const quotient = divide ? divideDecimal(gross, basis) : gross;
	if (quotient === undefined) throw new RangeError("undefined quantity ratio");
	const net = subtractDecimal(quotient, deduction);
	const floored = hasFloor ? maxDecimal(net, low) : net;
	return hasCap ? minDecimal(floored, high) : floored;
}

export function lower(
	requested: Posting["kind"],
	rebate: boolean,
	quantity: Decimal,
	lifetime: boolean,
	currency: boolean,
	foreign: boolean,
	exchange: boolean,
	fx: Decimal,
) {
	const reverse = requested === "charge" && rebate;
	const kind = reverse ? "refund" : requested;
	const size = reverse ? negateDecimal(quantity) : quantity;
	const cash = kind === "charge" || kind === "refund";
	const amount = cash ? multiplyDecimal(size, fx) : size;
	const payable = kind === "set" || compareDecimal(size, DECIMAL_ZERO) >= 0;
	const policy =
		(kind === "credit" || lifetime === false) &&
		(cash || (currency === false && exchange === false));
	return {
		valid:
			payable &&
			policy &&
			foreign === exchange &&
			compareDecimal(fx, DECIMAL_ZERO) > 0,
		action: kind,
		magnitude: size,
		units: amount,
		converted: cash
			? kind === "charge"
				? amount
				: negateDecimal(amount)
			: DECIMAL_ZERO,
	};
}
