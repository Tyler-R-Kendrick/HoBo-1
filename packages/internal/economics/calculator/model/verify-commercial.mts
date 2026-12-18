import { deepStrictEqual, ok, strictEqual } from "node:assert/strict";
import {
	type CommercialRequest,
	optimizeCommercialPlan,
	parseCommercialRequest,
} from "../dist/index.js";
import { certifyAdmission } from "./commercial-admission.mts";
import { certifyMeters, scenario } from "./scenario.mts";
import {
	all,
	any,
	choose,
	decimal,
	equal,
	implies,
	problem,
	type Solver,
	sum,
} from "./terms.mts";
import { replayVisits, searchError, verifyVisits } from "./visits.mts";

type Optimal = Extract<
	ReturnType<typeof optimizeCommercialPlan>,
	{ status: "optimal" }
>;
type Distribution = {
	cash: string;
	exposure: string;
	units: string;
	weight: string;
}[];
function scores(p: Solver, r: CommercialRequest, d: Distribution) {
	const mass = decimal(10000 - (r.confidenceBps ?? 9500));
	const weighted = (key: "cash" | "units") =>
		p.term(sum(d.map((o) => `(* ${o[key]} ${o.weight})`)));
	const expected = weighted("cash"),
		units = weighted("units");
	const breach = p.term(
		sum(
			d.map((o) =>
				r.budget === undefined
					? "0"
					: choose(`(> ${o.exposure} ${decimal(r.budget)})`, o.weight),
			),
		),
	);
	const percentile = p.fresh("Real");
	const portions = d.map((o) => tailPortion(o.cash, o.weight, percentile));
	const strict = p.term(sum(portions.map((x) => x.high)));
	const inclusive = p.term(sum(portions.map((x) => x.covered)));
	p.requireTerm(tailThreshold(strict, inclusive, mass));
	const tail = p.term(
		tailTotal(percentile, mass, sum(portions.map((x) => x.difference))),
	);
	const worst = d
		.map((o) => o.cash)
		.reduce((a, b) => p.term(`(larger ${a} ${b})`));
	return {
		worst,
		expected,
		breach,
		units,
		mass,
		tail,
		percentile,
		unit: p.term(choose(`(> ${units} 0)`, `(/ ${expected} ${units})`)),
	};
}
type Scores = ReturnType<typeof scores>;
export function covers(a: Scores, b: Scores) {
	return all(
		...(["expected", "worst", "breach", "tail", "percentile"] as const).map(
			(k) => `(<= ${a[k]} ${b[k]})`,
		),
		implies(
			`(> ${b.units} 0)`,
			`(and (> ${a.units} 0) (<= ${a.unit} ${b.unit}))`,
		),
	);
}

export function frontierRow(
	slot: string,
	index: string,
	chosen: string,
	actual: string,
) {
	return implies(equal(slot, index), equal(chosen, actual));
}
export function earlierPair(left: string, right: string, length: string) {
	return `(and (<= 0 ${left}) (< ${left} ${right}) (< ${right} ${length}))`;
}
function frontierVector(p: Solver, vectors: Scores[], slot: string): Scores {
	function field(key: keyof Scores) {
		const chosen = p.fresh("Real");
		for (const [index, row] of vectors.entries())
			p.requireTerm(frontierRow(slot, String(index), chosen, row[key]));
		return chosen;
	}
	return {
		worst: field("worst"),
		expected: field("expected"),
		breach: field("breach"),
		tail: field("tail"),
		percentile: field("percentile"),
		units: field("units"),
		unit: field("unit"),
		mass: field("mass"),
	};
}

export function verifyCommercial(
	input: CommercialRequest,
	supplied?: ReturnType<typeof optimizeCommercialPlan>,
) {
	return certifyCommercial(input, supplied).checks;
}

export function certifyCommercial(
	input: CommercialRequest,
	supplied?: ReturnType<typeof optimizeCommercialPlan>,
) {
	const r = parseCommercialRequest(input);
	let actual: ReturnType<typeof optimizeCommercialPlan>;
	try {
		actual = optimizeCommercialPlan(r);
	} catch (error) {
		if (supplied !== undefined || !(error instanceof Error)) throw error;
		const detail =
			error instanceof RangeError && error.cause !== undefined
				? { detail: error.cause }
				: {};
		if (searchError(error, r)) {
			const admission = certifyAdmission(r);
			const { visits, checks } = replayVisits(r, error);
			return {
				checks: admission + checks + certifyMeters(r).checks,
				report: {
					status: "rejected",
					reason: error.message,
					...detail,
					visits,
				} as const,
			};
		}
		if (!(error instanceof RangeError)) throw error;
		const checks = certifyAdmission(r, error.message, error.cause);
		return {
			checks,
			report: {
				status: "rejected",
				reason: error.message,
				...detail,
				visits: 0,
			} as const,
		};
	}
	const report = supplied ?? actual;
	ok(
		Number.isSafeInteger(report.visits) &&
			report.visits > 0 &&
			report.visits <= r.limit,
		"search visits outside declared bounds",
	);
	const meters = certifyMeters(r);
	const admission = certifyAdmission(r);
	const replay = verifyVisits(r, report);
	let checks = admission + replay.checks + meters.checks;
	strictEqual(actual.visits, report.visits);
	strictEqual(actual.status, report.status);
	if (report.status === "incomplete") return { checks, report };
	ok(report.status === "optimal" || report.status === "infeasible");
	if (report.status === "optimal") {
		strictEqual(report.currency, r.currency);
		strictEqual(report.comparisons.length, r.plans.length);
		for (const item of [report.choice, ...report.frontier])
			ok(r.plans.some((plan) => plan.id === item.plan));
	}

	for (const [i, plan] of r.plans.entries()) {
		const p = problem();
		const outcomes = r.scenarios.map((s) =>
			scenario(p, r, plan, s, meters.readings.get(s)),
		);
		const a = scores(p, r, outcomes);
		p.requireTerm(`(<= ${a.breach} ${decimal(r.breachBps ?? 0)})`);
		if (r.objective === "unit") p.requireTerm(`(> ${a.units} 0)`);
		const best: Optimal["comparisons"][number] | undefined =
			report.status === "optimal" ? report.comparisons[i] : undefined;
		if (report.status === "optimal") strictEqual(best?.plan, plan.id);
		if (!best || "status" in best) p.check("infeasible plan", "true", "unsat");
		if (report.status === "optimal") {
			for (const item of [
				report.choice,
				...report.frontier,
				...(best && !("status" in best) ? [best] : []),
			]) {
				if (item.plan !== plan.id) continue;
				strictEqual(item.outcomes.length, outcomes.length);
				const risk = item.risk;
				p.check(
					"ledger and risk witness",
					all(
						item.outcomes.map((o, j) => outcomes[j]?.witness(o) ?? "false"),
						equal(a.worst, decimal(risk.worst)),
						equal(a.expected, `(* 10000 ${decimal(risk.expected)})`),
						equal(a.breach, decimal(risk.breachBps)),
						equal(a.percentile, decimal(risk.percentile)),
						equal(`(display (/ ${a.tail} ${a.mass}))`, decimal(risk.tail)),
						risk.perOutcome === undefined
							? equal(a.units, "0")
							: all(
									`(> ${a.units} 0)`,
									equal(`(display ${a.unit})`, decimal(risk.perOutcome)),
								),
					),
					"sat",
				);
			}
			for (const item of [
				report.choice,
				...(best && !("status" in best) ? [best] : []),
			]) {
				p.check(
					"strictly better policy",
					`(< ${a[r.objective]} ${exact(p, r, item)[r.objective]})`,
					"unsat",
				);
			}
			if (i < r.plans.findIndex((x) => x.id === report.choice.plan)) {
				const selected = exact(p, r, report.choice);
				p.check(
					"earlier plan ties the selected policy",
					equal(a[r.objective], selected[r.objective]),
					"unsat",
				);
			}
			const frontier = report.frontier.map((item) => exact(p, r, item));
			p.check(
				"unrepresented policy",
				`(not ${any(frontier.map((b) => covers(b, a)))})`,
				"unsat",
			);
			for (const b of frontier) {
				p.check(
					"dominated frontier member",
					all(covers(a, b), `(not ${covers(b, a)})`),
					"unsat",
				);
			}
		}
		checks += p.prove();
	}
	if (report.status === "optimal" && report.frontier.length > 1) {
		const uniqueness = problem();
		const vectors = report.frontier.map((item) => exact(uniqueness, r, item));
		const left = uniqueness.fresh("Int"),
			right = uniqueness.fresh("Int");
		uniqueness.requireTerm(earlierPair(left, right, String(vectors.length)));
		const first = frontierVector(uniqueness, vectors, left);
		const second = frontierVector(uniqueness, vectors, right);
		uniqueness.check("frontier pair has a witness", "true", "sat");
		uniqueness.check(
			"duplicate or dominated vector",
			covers(first, second),
			"unsat",
		);
		checks += uniqueness.prove();
	}
	if (report.status === "optimal") {
		deepStrictEqual(
			report.choice,
			report.comparisons.find((x) => x.plan === report.choice.plan),
			"choice differs from plan winner",
		);
	}
	replay.confirm(report);
	if (supplied) deepStrictEqual(supplied, actual);
	return { checks, report };
}

function exact(p: Solver, r: CommercialRequest, item: Optimal["choice"]) {
	return scores(
		p,
		r,
		item.outcomes.map((o) => ({
			cash: decimal(o.cash),
			units: decimal(o.units),
			exposure: decimal(o.exposure),
			weight: decimal(o.probabilityBps),
		})),
	);
}

export function tailInterval(mass: string, above: string, weight: string) {
	return {
		share: `(larger 0 (smaller ${weight} (- ${mass} ${above})))`,
		boundary: `(and (<= ${above} ${mass}) (> (+ ${above} ${weight}) ${mass}))`,
	};
}
export function tailPortion(cost: string, weight: string, pivot: string) {
	const greater = `(> ${cost} ${pivot})`;
	return {
		high: choose(greater, weight),
		covered: choose(`(>= ${cost} ${pivot})`, weight),
		difference: choose(greater, `(* ${weight} (- ${cost} ${pivot}))`),
	};
}
export function tailThreshold(strict: string, inclusive: string, mass: string) {
	return all(`(<= ${strict} ${mass})`, `(> ${inclusive} ${mass})`);
}
export function tailTotal(pivot: string, mass: string, extra: string) {
	return `(+ (* ${pivot} ${mass}) ${extra})`;
}
