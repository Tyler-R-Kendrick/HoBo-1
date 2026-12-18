import { strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import type {
	Adjustment,
	Bundle,
	CommercialRule,
	Grant,
	Measurement,
	MeterRate,
	Valuation,
} from "../dist/index.js";

import { historyIndex } from "./history-index.mts";
import { decimalBounds, precisionPredicate } from "./precision.mts";

export function decimal(value: string | number) {
	const text = String(value);
	if (!/^-?(0|[1-9][0-9]*)(\.[0-9]+)?$/.test(text))
		throw new Error("nondecimal proof operand");
	const magnitude = text.replace(/^-/, "") + (text.includes(".") ? "" : ".0");
	return text.startsWith("-") ? `(- ${magnitude})` : magnitude;
}
export function sum(values: string[]) {
	return values.length > 0 ? `(+ 0.0 ${values.join(" ")})` : "0.0";
}
export function all(...conditions: (string | readonly string[])[]) {
	return `(and true ${conditions.flat().join(" ")})`;
}
export function any(conditions: string[]) {
	return `(or false ${conditions.join(" ")})`;
}
export function choose(condition: string, yes: string, no = "0.0") {
	return `(ite ${condition} ${yes} ${no})`;
}
export function plus(table: Map<string, string>, key: string, delta: string) {
	table.set(key, sum([table.get(key) ?? "0.0", delta]));
}
export function quantize(value: string, rule: Measurement | Valuation) {
	if (rule.multiple === undefined) return value;
	const factor = decimal(rule.multiple);
	const mode = rule.rounding ?? "ceil";
	return `(* ${factor} (${mode === "half-up" ? "nearest" : mode} (/ ${value} ${factor})))`;
}
export function scaledPrice(price: string, per: string) {
	return `(/ (* ${price} ${10n ** 512n}.0) ${per})`;
}
export function exactPrice(quotient: string) {
	return `(is_int ${quotient})`;
}
export function tariffDomain(rate: MeterRate) {
	const per = decimal(rate.per);
	const first = rate.bands[0];
	const basis = all(`(> ${per} 0)`, equal(decimal(first.from), "0"));
	if (rate.mode === "package")
		return all(
			basis,
			String(rate.bands.length === 1),
			equal(decimal(first.flat), "0"),
		);
	return all(
		basis,
		rate.bands.map((band, i) => {
			const previous = rate.bands[i - 1];
			return all(
				previous
					? `(< ${decimal(previous.from)} ${decimal(band.from)})`
					: "true",
				exactPrice(scaledPrice(decimal(band.price), per)),
			);
		}),
	);
}
export function adjustedInvoice(
	value: string,
	applies: string,
	factor: string,
	deduction: string,
	low: string,
	high?: string,
) {
	const reduced = `(larger ${low} (- (* ${value} ${factor}) ${deduction}))`;
	return choose(
		applies,
		high === undefined ? reduced : `(smaller ${high} ${reduced})`,
		value,
	);
}
export function packageInvoice(q: string, price: string, size: string) {
	return `(* ${price} (ceil (/ ${q} ${size})))`;
}
export function invoiceBand(
	mode: "volume" | "graduated",
	q: string,
	start: string,
	end: string | undefined,
	flat: string,
	price: string,
	size: string,
) {
	const covered =
		mode === "volume" ? q : `(- ${end ? `(smaller ${q} ${end})` : q} ${start})`;
	const active =
		mode === "volume"
			? all(`(>= ${q} ${start})`, end ? `(< ${q} ${end})` : "true")
			: `(> ${covered} 0)`;
	return choose(active, `(+ ${flat} (* ${covered} (/ ${price} ${size})))`);
}
export function tariff(
	rate: MeterRate,
	quantity: string,
	baseline = decimal(rate.baseline),
) {
	const size = decimal(rate.per);
	function invoice(q: string) {
		if (rate.mode === "package")
			return packageInvoice(q, decimal(rate.bands[0].price), size);
		const mode = rate.mode;
		return sum(
			rate.bands.map((band, index) => {
				const start = decimal(band.from);
				const next = rate.bands[index + 1];
				const end = next ? decimal(next.from) : undefined;
				return invoiceBand(
					mode,
					q,
					start,
					end,
					decimal(band.flat),
					decimal(band.price),
					size,
				);
			}),
		);
	}
	return `(- ${invoice(sum([quantity, baseline]))} ${invoice(baseline)})`;
}

export const arithmetic = `
(set-logic ALL)
(define-fun smaller ((x Real)(y Real)) Real (ite (< x y) x y))
(define-fun larger ((x Real)(y Real)) Real (ite (> x y) x y))
(define-fun floor ((x Real)) Int (to_int x))
(define-fun ceil ((x Real)) Int (- (floor (- x))))
(define-fun nearest ((x Real)) Int (ite (< x 0) (ceil (- x 0.5)) (floor (+ x 0.5))))
(define-fun display ((x Real)) Real (/ (nearest (* x 1000000000000000000.0)) 1000000000000000000.0))
`;
export function problem() {
	const lines = [arithmetic];
	let usesPrecision = false;
	const bounds = decimalBounds();
	function bounded(value: string, guard = "true") {
		const id = term(value);
		if (bounds.certified(id)) return id;
		if (!usesPrecision) {
			lines.push(precisionPredicate);
			usesPrecision = true;
		}

		requireTerm(implies(guard, `(commercialPrecision ${id})`));
		return id;
	}
	const names = new Map<string, string>();
	const answers: string[] = [];
	const labels: string[] = [];
	let serial = 0;
	function fresh(sort: string) {
		const id = `v${serial++}`;
		lines.push(`(declare-const ${id} ${sort})`);
		return id;
	}
	function term(formula: string, sort = "Real") {
		const id = fresh(sort);
		if (sort === "Real") bounds.record(id, formula);
		lines.push(`(assert (= ${id} ${formula}))`);
		return id;
	}
	function requireTerm(formula: string) {
		lines.push(`(assert ${formula})`);
	}
	function choice(key: string, low: number, high: number) {
		const prior = names.get(key);
		if (prior) return prior;
		const id = fresh("Int");
		names.set(key, id);
		requireTerm(
			`(and (<= ${low < 0 ? `(- ${-low})` : low} ${id}) (<= ${id} ${high}))`,
		);
		return id;
	}
	function check(label: string, predicate: string, answer: "sat" | "unsat") {
		lines.push(`(push)(assert ${predicate})(check-sat)(pop)`);
		labels.push(label);
		answers.push(answer);
	}
	function prove() {
		if (answers.length === 0) return 0;
		const output = execFileSync(
			process.env.HOBO_Z3 ?? "z3",
			["-in", "-T:120"],
			{
				input: lines.join("\n"),
				encoding: "utf8",
				maxBuffer: Math.max(1048576, 7 * answers.length),
			},
		)
			.trim()
			.split(/\s+/);
		for (const [i, expected] of answers.entries())
			strictEqual(output[i], expected, labels[i]);
		strictEqual(output.length, answers.length);
		return answers.length;
	}
	return {
		term,
		requireTerm,
		choice,
		check,
		prove,
		fresh,
		bounded,
		extendHistory: historyIndex(),
	};
}
export type Solver = ReturnType<typeof problem>;
export function equal(a: string, b: string) {
	return `(= ${a} ${b})`;
}
export function implies(condition: string, result: string) {
	return `(=> ${condition} ${result})`;
}
export function windowAt(
	w:
		| Adjustment
		| Bundle
		| CommercialRule
		| Grant
		| { starts?: number; expires?: number },
	time: number,
) {
	return time >= (w.starts ?? 0) && time < (w.expires ?? Infinity);
}
export function recordMatches(
	values: Map<string, string>,
	reported: Record<string, string>,
	present: Map<string, string> = new Map(),
) {
	const keys = new Set([
		...values.keys(),
		...present.keys(),
		...Object.keys(reported),
	]);
	return all(
		Array.from(keys, (key) => {
			const exists = present.get(key) ?? String(values.has(key));
			if (!Object.hasOwn(reported, key)) return `(not ${exists})`;
			const value = values.get(key);
			if (value === undefined) return "false";
			return all(exists, equal(value, decimal(reported[key] ?? "")));
		}),
	);
}

export function precedes(
	x: string,
	y: string,
	earlier: boolean,
	descending: boolean,
) {
	const op = descending ? ">" : "<";
	return `(${op}${earlier ? "=" : ""} ${x} ${y})`;
}
