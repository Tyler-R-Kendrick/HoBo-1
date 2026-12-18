import { ok, strictEqual } from "node:assert/strict";
import {
	addDecimal,
	compareDecimal,
	DECIMAL_ZERO,
	type Decimal,
	formatDecimal,
	maxDecimal,
	minDecimal,
	multiplyDecimal,
	subtractDecimal,
} from "../dist/decimal.js";
import type {
	Adjustment,
	ComparisonRequest,
	MeterRate,
	ProviderOffer,
} from "../dist/index.js";
import { amount, incrementalRate } from "../dist/rates.js";
import { convertUnits } from "../dist/settlement.js";
import { replayWallet } from "./funding-work.mts";
import {
	decimal,
	equal,
	exactPrice,
	problem,
	scaledPrice,
	tariff,
	windowAt,
} from "./terms.mts";

export function verifyComparisonFailure(
	r: ComparisonRequest,
	error: RangeError,
) {
	const p = problem();
	const stop = Symbol();
	let offerId: string | undefined;
	const seen = new Set<string>();
	function guard(reason: string, bad: boolean, condition: string) {
		if (!bad && seen.has(condition)) return;
		seen.add(condition);

		p.check(reason, condition, bad ? "sat" : "unsat");
		if (bad) {
			strictEqual(reason, error.message);
			throw stop;
		}
	}
	function unique(keys: string[], message: string) {
		const sorted = keys.slice().sort();
		const ids = new Map(keys.map((key, i) => [key, i]));
		guard(
			message,
			sorted.some((x, i) => i > 0 && x === sorted[i - 1]),
			keys.length < 2
				? "false"
				: `(not (distinct ${keys.map((k) => ids.get(k)).join(" ")}))`,
		);
	}
	function adjustments(steps: Adjustment[] = [], value = DECIMAL_ZERO) {
		let result = value;
		for (const step of steps) {
			const begin = step.starts ?? 0,
				end = step.expires ?? 4294967296;
			guard("empty pricing window", begin >= end, `(>= ${begin} ${end})`);
			if (!windowAt(step, r.at)) continue;
			if (step.dimension !== undefined) {
				const measured = r.usage.find((u) => u.dimension === step.dimension);
				guard(
					"missing adjustment condition",
					!measured || step.threshold === undefined,
					`(not (and ${!!measured} ${step.threshold !== undefined}))`,
				);
				ok(measured && step.threshold !== undefined);
				if (
					compareDecimal(amount(measured.quantity), amount(step.threshold)) < 0
				)
					continue;
			} else
				guard(
					"threshold requires a dimension",
					step.threshold !== undefined,
					String(step.threshold !== undefined),
				);
			const low = amount(step.minimum);
			const high =
				step.maximum === undefined ? undefined : amount(step.maximum);
			if (high)
				guard(
					"inverted adjustment limits",
					compareDecimal(low, high) > 0,
					`(> ${decimal(step.minimum)} ${decimal(step.maximum ?? "0")})`,
				);
			result = maxDecimal(
				low,
				subtractDecimal(
					multiplyDecimal(result, amount(step.factor)),
					amount(step.deduction),
				),
			);
			if (high) result = minDecimal(result, high);
		}
		return result;
	}
	function rateChecks(rate: MeterRate) {
		const first = rate.bands[0],
			per = amount(rate.per);
		guard(
			"expected positive rate basis and first band at zero",
			per.coefficient === 0n || amount(first.from).coefficient !== 0n,
			`(or (= ${decimal(rate.per)} 0) (distinct ${decimal(first.from)} 0))`,
		);
		if (rate.mode === "package") {
			guard(
				"package requires a single price",
				rate.bands.length !== 1 || amount(first.flat).coefficient !== 0n,
				`(or (distinct ${rate.bands.length} 1) (distinct ${decimal(first.flat)} 0))`,
			);
			return;
		}
		for (const [i, band] of rate.bands.entries()) {
			const next = rate.bands[i + 1];
			if (next)
				guard(
					"bands must be strictly increasing",
					compareDecimal(amount(next.from), amount(band.from)) <= 0,
					`(<= ${decimal(next.from)} ${decimal(band.from)})`,
				);
			const price = amount(band.price);
			const scaled =
				price.coefficient * 10n ** BigInt(512 + per.scale - price.scale);
			guard(
				"unit price needs an exact decimal representation",
				scaled % per.coefficient !== 0n,
				`(not ${exactPrice(scaledPrice(decimal(band.price), decimal(rate.per)))})`,
			);
		}
	}
	function offer(o: ProviderOffer) {
		offerId = o.id;
		unique(
			o.rates.map((rate) => rate.dimension),
			"duplicate rate dimension",
		);
		const needs = new Map<string, Decimal>();
		for (const item of r.usage) {
			const rate = o.rates.find((x) => x.dimension === item.dimension);
			const q = rate && convertUnits(item.quantity, item.unit, rate.unit);
			if (!rate || q === undefined) return;
			rateChecks(rate);
			const base = incrementalRate(rate, amount(q));
			p.check(
				"earlier rate",
				equal(tariff(rate, decimal(q)), decimal(formatDecimal(base))),
				"sat",
			);
			const value = adjustments(rate.adjustments, base);
			if (rate.settlement !== "cash")
				needs.set(
					rate.settlement,
					addDecimal(needs.get(rate.settlement) ?? DECIMAL_ZERO, value),
				);
		}
		if ([...needs.values()].some((x) => x.coefficient < 0n)) return;
		if (replayWallet(r, o, needs, guard) === "funded")
			adjustments(o.adjustments);
	}
	try {
		unique(
			r.usage.map((u) => u.dimension),
			"aggregate each dimension once",
		);
		unique(
			r.offers.map((o) => o.id),
			"duplicate offer",
		);
		guard(
			"incomparable currencies",
			r.offers.some((o) => o.currency !== r.offers[0].currency),
			`(distinct ${new Set(r.offers.map((o) => o.currency)).size} 1)`,
		);
		for (const o of r.offers) offer(o);
	} catch (cause) {
		if (cause !== stop) throw cause;
		return {
			checks: p.prove(),
			rejection: {
				status: "rejected",
				reason: error.message,
				offerId,
			} as const,
		};
	}
	throw error;
}
