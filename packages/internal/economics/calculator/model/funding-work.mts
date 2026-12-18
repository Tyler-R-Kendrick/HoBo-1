import { ok } from "node:assert/strict";
import {
	addDecimal as add,
	compareDecimal as cmp,
	type Decimal,
	formatDecimal as fmt,
	maxDecimal as max,
	minDecimal as min,
	multiplyDecimal as mul,
	subtractDecimal as sub,
	DECIMAL_ZERO as zero,
} from "../dist/decimal.js";
import type { ComparisonRequest, Grant, ProviderOffer } from "../dist/index.js";
import { amount, incrementalRate } from "../dist/rates.js";
import { convertUnits } from "../dist/settlement.js";
import { historyIndex } from "./history-index.mts";
import { any, decimal, equal, type Solver, windowAt } from "./terms.mts";

export function exhausted(
	r: ComparisonRequest,
	o: ProviderOffer,
	usage: Map<string, string>,
	p: Solver,
) {
	const needs = new Map<string, Decimal>();
	for (const item of r.usage) {
		const rate = o.rates.find((x) => x.dimension === item.dimension);
		ok(rate);
		if (rate.settlement === "cash") continue;
		const q = convertUnits(item.quantity, item.unit, rate.unit);
		ok(q);
		let v = incrementalRate(rate, amount(q));
		for (const a of rate.adjustments ?? []) {
			if (!windowAt(a, r.at)) continue;
			if (a.dimension !== undefined) {
				const measured = r.usage.find((u) => u.dimension === a.dimension);
				ok(measured && a.threshold !== undefined);
				if (cmp(amount(measured.quantity), amount(a.threshold)) < 0) continue;
			}
			v = max(
				amount(a.minimum),
				sub(mul(v, amount(a.factor)), amount(a.deduction)),
			);
			if (a.maximum !== undefined) v = min(v, amount(a.maximum));
		}
		needs.set(rate.settlement, add(needs.get(rate.settlement) ?? zero, v));
	}
	for (const [asset, value] of usage) {
		const n = needs.get(asset);
		ok(n);
		p.check(
			"funding replay demand",
			`(not ${equal(value, decimal(fmt(n)))})`,
			"unsat",
		);
	}
	return replayWallet(r, o, needs) === "incomplete";
}
export function replayWallet(
	r: ComparisonRequest,
	o: ProviderOffer,
	needs: Map<string, Decimal>,
	guard?: (reason: string, bad: boolean, condition: string) => void,
) {
	function window(w: { starts?: number; expires?: number }) {
		guard?.(
			"empty pricing window",
			(w.starts ?? 0) >= (w.expires ?? 4294967296),
			`(<= ${w.expires ?? 4294967296} ${w.starts ?? 0})`,
		);
		return windowAt(w, r.at);
	}
	function grants(list: Grant[] = [], out = new Map<string, Decimal>()) {
		for (const g of list) {
			guard?.(
				"cash cannot be issued as a grant",
				g.asset === "cash",
				String(g.asset === "cash"),
			);
			if (window(g))
				out.set(g.asset, add(out.get(g.asset) ?? zero, amount(g.amount)));
		}
		return out;
	}
	const balances = grants(o.balances);
	grants(o.reserves, needs);
	const extend = historyIndex();
	function reduce(row: Map<string, Decimal>, credit: Map<string, Decimal>) {
		const next = new Map<string, Decimal>();
		for (const [key, value] of row)
			next.set(key, max(zero, sub(value, credit.get(key) ?? zero)));
		return next;
	}
	function identity(row: Map<string, Decimal>) {
		let key = 0n;
		for (const value of row.values()) key = extend(key, fmt(value));
		return key;
	}
	function unpaid(row: Map<string, Decimal>) {
		for (const v of row.values()) if (v.coefficient > 0n) return true;
		return false;
	}
	const initial = reduce(needs, balances);
	const frontier = new Map([[identity(initial), initial]]);
	let left = 100000;
	const ids = new Set<string>();
	for (const b of o.bundles ?? []) {
		guard?.("duplicate bundle", ids.has(b.id), String(ids.has(b.id)));
		ids.add(b.id);
		guard?.(
			"invalid bundle schedule",
			b.purchased > b.limit || b.stages[0].after !== 0,
			`(or (> ${b.purchased} ${b.limit}) (distinct ${b.stages[0].after} 0))`,
		);
		guard?.(
			"purchase thresholds must increase",
			b.stages.some(
				(stage, i) => stage.after <= (b.stages[i - 1]?.after ?? -1),
			),
			any(
				b.stages
					.slice(1)
					.map((s, i) => `(<= ${s.after} ${b.stages[i]?.after ?? 0})`),
			),
		);
		if (!window(b)) continue;
		let pending = [...frontier.values()].filter(unpaid);
		let index = 0;
		for (let prior = b.purchased; pending.length && prior < b.limit; prior++) {
			left -= pending.length;
			if (left < 0) return "incomplete";
			while ((b.stages[index + 1]?.after ?? Infinity) <= prior) index++;
			const stage = b.stages[index];
			ok(stage);
			left -= stage.rewards.length;
			if (left < 0) return "incomplete";
			const credits = grants(stage.rewards);
			pending = pending
				.map((row) => {
					const target = reduce(row, credits);
					frontier.set(identity(target), target);
					return target;
				})
				.filter(unpaid);
		}
	}
	return [...frontier.values()].some((row) => !unpaid(row))
		? "funded"
		: "short";
}
