import { ok } from "node:assert/strict";
import { checkAmount } from "../dist/_generated/cue/data_models/parse.js";
import { formatDecimal } from "../dist/decimal.js";
import type {
	CommercialPlan,
	CommercialRequest,
	CommercialRule,
	MarketScenario,
	Measurement,
	optimizeCommercialPlan,
	Predicate,
	Valuation,
} from "../dist/index.js";
import {
	append,
	emptyLog,
	journalEntries,
	records,
} from "../dist/journal-log.js";
import { observations as observe } from "../dist/measurement.js";

import {
	all,
	any,
	choose,
	decimal,
	equal,
	implies,
	precedes,
	problem,
	quantize,
	recordMatches,
	type Solver,
	sum,
	tariff,
	tariffDomain,
	windowAt,
} from "./terms.mts";

export function valuationTerms(
	value: string,
	spec: Pick<Valuation, "price" | "per" | "deduct" | "minimum" | "maximum">,
	get: (ref: string) => string,
	product: (value: string) => string = (x) => x,
) {
	const required: string[] = [];
	if (spec.price !== undefined)
		value = product(`(* ${value} ${get(spec.price)})`);
	if (spec.per !== undefined) {
		const per = get(spec.per);
		required.push(`(> ${per} 0)`);
		value = `(display (/ ${value} ${per}))`;
	}
	if (spec.deduct !== undefined) value = `(- ${value} ${get(spec.deduct)})`;
	const low = spec.minimum === undefined ? undefined : get(spec.minimum);
	const high = spec.maximum === undefined ? undefined : get(spec.maximum);
	if (low !== undefined) value = `(larger ${value} ${low})`;
	if (high !== undefined) value = `(smaller ${value} ${high})`;
	if (low !== undefined && high !== undefined)
		required.push(`(<= ${low} ${high})`);
	return { allowed: all(...required), result: value };
}

export const reverses = (delta: string, amount: string) =>
	all(`(< ${delta} 0)`, `(< ${amount} 0)`);
export const signedFlow = (amount: string, fx: string, refund: boolean) =>
	`(* ${amount} ${fx} ${refund ? "(- 1)" : "1"})`;
export const framePeak = (peak: string, total: string) =>
	`(larger ${peak} ${total})`;
export const debitDifference = (balance: string, due: string) =>
	`(- ${balance} ${due})`;
export const debitRemainder = (difference: string) =>
	`(larger 0 ${difference})`;
export const debitShortfall = (difference: string) =>
	`(larger 0 (- ${difference}))`;

export function chosenIteration(
	pick: string,
	rule: string,
	times: string,
	iteration: string,
) {
	return all(equal(pick, rule), `(> ${times} ${iteration})`);
}
export function requiresEligibility(
	run: string,
	entry: string,
	live: string,
	first: string,
) {
	return implies(run, choose(first, entry, live));
}

type Best = Extract<
	ReturnType<typeof optimizeCommercialPlan>,
	{ status: "optimal" }
>["choice"];
type Outcome = Best["outcomes"][number];

export function rankBit(x: string, y: string, earlier: boolean) {
	return choose(precedes(x, y, earlier, false), "1", "0");
}
export function atRank(prior: string, rank: string) {
	return equal(prior, `(- ${rank} 1)`);
}
export function verifyRank(
	p: Solver,
	values: string[],
	rank: number,
	index: number,
) {
	ok(Number.isSafeInteger(rank) && rank > 0 && rank <= values.length);
	const value = values[index];
	ok(value);
	const prior = sum(values.map((w, j) => rankBit(w, value, j < index)));
	p.check(
		"percentile sample rank",
		`(not ${atRank(prior, String(rank))})`,
		"unsat",
	);
	return value;
}
export function withinRank(less: string, through: string, weight: string) {
	return `(and (< (* 10000 ${less}) ${weight}) (<= ${weight} (* 10000 ${through})))`;
}
function measure(
	p: Solver,
	s: MarketScenario,
	finish: number,
	m: Measurement,
	candidate: string,
) {
	const frame = s.frames[finish];
	ok(frame);
	let start = finish;
	const cutoff = frame.at - (m.seconds ?? 1);
	while (start > 0) {
		const prior = s.frames[start - 1];
		ok(prior);
		if (prior.at <= cutoff) break;
		start--;
	}
	const observations = s.frames
		.slice(start, finish + 1)
		.map((f) => (f.samples ?? []).filter((x) => x.name === m.source));
	let count = 0n;
	let unique = 0n;
	const keys = new Set<string>();
	let result = "0.0";
	let less = "0";
	let through = "0";
	for (const batch of observations) {
		for (const x of batch) {
			const v = p.bounded(
				quantize(`(* ${decimal(x.value)} ${decimal(x.multiplier ?? "1")})`, m),
			);
			count++;
			switch (m.aggregation) {
				case "unique":
					ok(x.key !== undefined);
					if (!keys.has(x.key)) {
						unique++;
						keys.add(x.key);
					}
					break;
				case "count":
					break;
				case "latest":
					result = v;
					break;
				case "peak":
					result = p.term(`(larger ${result} ${v})`);
					break;
				case "sum":
					result = p.term(`(+ ${result} ${v})`);
					break;
				case "percentile":
					less = p.term(`(+ ${less} ${rankBit(v, candidate, false)})`, "Int");
					through = p.term(
						`(+ ${through} ${rankBit(v, candidate, true)})`,
						"Int",
					);
					break;
			}
		}
	}
	if (m.aggregation === "percentile") {
		const weight = count * BigInt(m.percentileBps ?? 0);
		return withinRank(less, through, String(weight));
	}
	if (m.aggregation === "count") result = decimal(String(count));
	if (m.aggregation === "unique") result = decimal(String(unique));
	if (m.aggregation === "latest") ok(count > 0n);
	return equal(result, candidate);
}
type Readings = ReadonlyMap<string, string>[];
export function certifyMeters(request: CommercialRequest, run = observe) {
	const readings = new Map<MarketScenario, Readings>();
	const specs = request.measurements ?? [];
	if (!specs.length) return { readings, checks: 0 };
	const proof = problem();
	const matches: string[] = [];
	for (const market of request.scenarios) {
		const actual = run(market, specs);
		ok(actual.length === market.frames.length);
		const rows: Readings = [];
		for (const [i, frame] of market.frames.entries()) {
			const compiled = actual[i];
			ok(
				compiled &&
					compiled.at === frame.at &&
					compiled.signal === (frame.signal ?? null) &&
					compiled.measured.size === specs.length,
			);
			const values = new Map<string, string>();
			for (const spec of specs) {
				const value = compiled.measured.get(spec.id);
				ok(value);
				const literal = decimal(formatDecimal(value));
				matches.push(measure(proof, market, i, spec, literal));
				values.set(spec.id, literal);
			}
			rows.push(values);
		}
		readings.set(market, rows);
	}
	proof.check("measurement terms have a model", "true", "sat");
	proof.check("compiled meter mismatch", `(not ${all(matches)})`, "unsat");
	return { readings, checks: proof.prove() };
}
export const unboundedExpiry = 2 ** 33;
export function scenario(
	p: Solver,
	request: CommercialRequest,
	plan: CommercialPlan,
	s: MarketScenario,
	readings: Readings | undefined,
) {
	let at = 0,
		cash = "0.0",
		exposure = "0.0",
		subtotal = "0.0",
		index = "0.0";
	const meters = new Map<string, string>(),
		paid = new Map<string, string>(),
		line = new Map<string, string>(),
		counts = new Map<string, string>(),
		vars = new Map<string, string>(),
		defined = new Map<string, string>();
	let lots = emptyLog<{
		asset: string;
		left: string;
		exists: string;
		starts?: number;
		expires?: number;
	}>();
	for (const g of plan.balances ?? [])
		lots = append(lots, { ...g, left: decimal(g.amount), exists: "true" });
	function balance(key: string) {
		let total = "0.0";
		for (const l of records(lots))
			if (l.asset === key && windowAt(l, at))
				total = p.term(sum([total, l.left]));
		return total;
	}
	function present(key: string) {
		let found = "false";
		for (const l of records(lots))
			if (l.asset === key && windowAt(l, at))
				found = p.term(any([found, l.exists]), "Bool");
		return found;
	}
	let traces = emptyLog<(o: Outcome) => string>();
	function read(ref: string, guard: string): string {
		if (ref === "at") return decimal(at);
		if (ref === "total") return cash;
		if (ref === "subtotal") return subtotal;
		const [tag, ...rest] = ref.split(":");
		const key = rest.join(":");
		if (!rest.length && checkAmount(ref).ok) return decimal(ref);
		if (key)
			switch (tag) {
				case "meter":
					if (meters.has(key)) return meters.get(key) ?? "0";
					break;
				case "balance":
					return balance(key);
				case "paid":
					return paid.get(key) ?? "0.0";
				case "line":
					return line.get(key) ?? "0.0";
				case "count":
					return counts.get(key) ?? "0.0";
				case "var":
					p.requireTerm(implies(guard, defined.get(key) ?? "false"));
					return vars.get(key) ?? "0.0";
			}
		p.requireTerm(`(not ${guard})`);
		return "0.0";
	}
	function matches(tests: Predicate[] = [], guard = "true") {
		let valid = guard;
		for (const test of tests) {
			const op = {
				lt: "<",
				le: "<=",
				eq: "=",
				ne: "distinct",
				ge: ">=",
				gt: ">",
			}[test.relation];
			valid = p.term(
				all(
					valid,
					`(${op} ${read(test.left, valid)} ${read(test.right, valid)})`,
				),
				"Bool",
			);
		}
		return valid;
	}
	function active(rule: CommercialRule) {
		return (
			windowAt(rule, at) &&
			(rule.cycleSeconds === undefined ||
				(at - (rule.starts ?? 0)) % rule.cycleSeconds <
					(rule.activeSeconds ?? 0))
		);
	}
	function eligible(rule: CommercialRule, guard: string) {
		return matches(
			rule.conditions,
			rule.limit
				? all(guard, `(< ${counts.get(rule.id) ?? "0"} ${rule.limit})`)
				: guard,
		);
	}
	function assess(spec: Valuation, guard: string) {
		const get = (ref: string) => read(ref, guard);
		let value = get(spec.quantity),
			delta = "0.0";
		if (spec.tariff !== undefined) {
			const rate = plan.tariffs?.find((r) => r.dimension === spec.tariff);
			if (!rate || rate.adjustments?.length) p.requireTerm(`(not ${guard})`);
			else {
				p.requireTerm(implies(guard, tariffDomain(rate)));
				const baseline =
					spec.baseline === undefined
						? decimal(rate.baseline)
						: get(spec.baseline);
				p.requireTerm(
					implies(guard, `(and (>= ${value} 0) (>= ${baseline} 0))`),
				);
				delta = p.term(tariff(rate, value, baseline));
				value = delta;
			}
		} else if (spec.baseline !== undefined) p.requireTerm(`(not ${guard})`);
		const adjusted = valuationTerms(value, spec, get, (x) =>
			p.bounded(x, guard),
		);
		p.requireTerm(implies(guard, adjusted.allowed));
		value = adjusted.result;
		if (spec.multiple !== undefined)
			p.requireTerm(implies(guard, `(> ${decimal(spec.multiple)} 0)`));
		else if (spec.rounding) p.requireTerm(`(not ${guard})`);
		return { amount: p.bounded(quantize(value, spec), guard), delta };
	}
	function add(table: Map<string, string>, key: string, value: string) {
		table.set(key, p.term(sum([table.get(key) ?? "0.0", value])));
	}
	let prefix = 0n;
	for (const [position, frame] of s.frames.entries()) {
		at = frame.at;
		line.clear();
		subtotal = "0.0";
		prefix = p.extendHistory(prefix, frame.signal ?? null);
		for (const m of request.measurements ?? []) {
			const value = readings?.[position]?.get(m.id);
			ok(value);
			meters.set(m.id, value);
		}
		for (const [j, group] of plan.decisions.entries()) {
			const key = `${prefix}:${j}`;
			const pick =
				group.mode === "all"
					? undefined
					: p.choice(
							key,
							group.mode === "one" ? 0 : -1,
							group.rules.length - 1,
						);
			const entry = pick
				? group.rules.map((rule) =>
						active(rule) ? eligible(rule, "true") : "false",
					)
				: [];
			for (const [k, rule] of group.rules.entries()) {
				const width = rule.repeat ?? 1;
				const times =
					pick && width > 1 ? p.choice(`${key}/${k}`, 1, width) : "1";
				if (!active(rule)) {
					if (pick) p.requireTerm(`(distinct ${pick} ${k})`);
					continue;
				}
				for (let i = 0; i < width; i++) {
					const run = pick
						? p.term(chosenIteration(pick, String(k), times, String(i)), "Bool")
						: eligible(rule, "true");
					if (pick)
						p.requireTerm(
							requiresEligibility(
								run,
								entry[k] ?? "false",
								i === 0 ? "false" : eligible(rule, run),
								String(i === 0),
							),
						);
					for (const posting of rule.postings ?? []) {
						const kind = posting.kind,
							account = posting.account,
							lifetime = posting.lifetime;
						const { amount, delta } = assess(posting.value, run);
						const source = posting.currency ?? request.currency;
						const fx = read(posting.exchange ?? "1", run);
						const monetary = kind === "charge" || kind === "refund";
						const reverse =
							kind === "charge" ? reverses(delta, amount) : "false";
						const size = choose(reverse, `(- ${amount})`, amount);
						const flow = p.term(signedFlow(amount, fx, kind === "refund"));
						p.requireTerm(
							implies(
								run,
								all(
									String(
										(lifetime === undefined || kind === "credit") &&
											(monetary || (!posting.currency && !posting.exchange)) &&
											(source !== request.currency) === !!posting.exchange,
									),
									`(> ${fx} 0)`,
									kind === "set" ? "true" : `(>= ${size} 0)`,
								),
							),
						);
						const slot = index;
						traces = append(traces, (o) => {
							let n = 0n;
							let matched = "false";
							for (const e of journalEntries(o.entries)) {
								if (
									e.account === account &&
									e.at === frame.at &&
									e.rule === rule.id &&
									e.currency === (monetary ? source : undefined)
								) {
									const same = all(
										equal(slot, String(n)),
										choose(
											reverse,
											String(e.kind === "refund"),
											String(e.kind === kind),
										),
										equal(size, decimal(e.amount)),
										monetary
											? equal(flow, decimal(e.converted ?? ""))
											: String(e.converted === undefined),
									);
									matched = p.term(any([matched, same]), "Bool");
								}
								n++;
							}
							return implies(run, matched);
						});
						index = p.term(sum([index, choose(run, "1")]));
						if (monetary) {
							const change = p.bounded(choose(run, flow));
							cash = p.bounded(sum([cash, change]));
							subtotal = p.bounded(sum([subtotal, change]));
							add(paid, account, change);
							add(line, account, change);
						} else if (kind === "credit") {
							lots = append(lots, {
								asset: account,
								left: p.term(choose(run, amount)),
								exists: run,
								expires: lifetime ? at + lifetime : unboundedExpiry,
							});
						} else if (kind === "set") {
							vars.set(
								account,
								p.term(choose(run, amount, vars.get(account) ?? "0.0")),
							);
							defined.set(
								account,
								p.term(any([defined.get(account) ?? "false", run]), "Bool"),
							);
						} else {
							let due = p.term(choose(run, amount));
							for (const lot of records(
								lots,
								(a, b) =>
									(a.expires ?? unboundedExpiry) -
									(b.expires ?? unboundedExpiry),
							)) {
								if (lot.asset !== account || !windowAt(lot, at)) continue;
								const difference = p.term(debitDifference(lot.left, due));
								lot.left = p.term(debitRemainder(difference));
								due = p.term(debitShortfall(difference));
							}
							p.requireTerm(equal(due, "0"));
						}
					}
					add(counts, rule.id, choose(run, "1"));
				}
			}
		}
		exposure = p.term(framePeak(exposure, cash));
		p.requireTerm(matches(plan.requirements));
	}
	p.requireTerm(matches(plan.closing));
	const units = read(request.outcome ?? "0", "true");
	p.requireTerm(`(>= ${units} 0)`);
	function witness(o: Outcome) {
		let length = 0n;
		for (const _ of journalEntries(o.entries)) length++;
		let evidence = "true";
		for (const check of records(traces))
			evidence = p.term(all(evidence, check(o)), "Bool");
		const names = new Set<string>();
		for (const lot of records(lots)) names.add(lot.asset);
		const assets = Array.from(names);
		return all(
			String(
				o.id === s.id &&
					o.probabilityBps === s.probabilityBps &&
					o.currency === request.currency,
			),
			equal(cash, decimal(o.cash)),
			equal(exposure, decimal(o.exposure)),
			equal(units, decimal(o.units)),
			equal(index, String(length)),
			recordMatches(vars, o.variables, defined),
			recordMatches(
				counts,
				o.counts,
				new Map(Array.from(counts, ([k, v]) => [k, `(> ${v} 0)`])),
			),
			recordMatches(
				new Map(assets.map((k) => [k, balance(k)])),
				o.remaining,
				new Map(assets.map((k) => [k, present(k)])),
			),
			evidence,
		);
	}
	return { cash, exposure, units, weight: decimal(s.probabilityBps), witness };
}
