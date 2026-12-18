import { strictEqual } from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { all, any, choose, equal, implies, problem } from "./terms.mts";
import {
	covers,
	tailInterval,
	tailPortion,
	tailThreshold,
	tailTotal,
} from "./verify-commercial.mts";
import { stageCount } from "./verify-comparison.mts";

const stages = problem();
const integer = () => stages.fresh("Int");
const owned = integer(),
	n = integer(),
	lower = integer(),
	upper = integer();
stages.requireTerm(
	`(and (>= ${owned} 0) (>= ${n} 0) (>= ${lower} 0) (> ${upper} ${lower}))`,
);
stages.check("stage domain", "true", "sat");
for (const end of [upper, undefined]) {
	const before = stageCount(owned, n, lower, end);
	const after = stageCount(owned, `(+ ${n} 1)`, lower, end);
	const index = `(+ ${owned} ${n})`;
	const applies = all(
		`(>= ${index} ${lower})`,
		end ? `(< ${index} ${end})` : "true",
	);
	stages.check(
		"stage recurrence",
		any([
			`(distinct ${stageCount(owned, "0", lower, end)} 0)`,
			`(distinct (- ${after} ${before}) ${choose(applies, "1")})`,
		]),
		"unsat",
	);
	stages.check(
		"off by one counterexample",
		all(equal(index, lower), equal(`(- ${after} ${before})`, "1")),
		"sat",
	);
}
stages.check(
	"arbitrary stage split",
	`(distinct ${stageCount(owned, n, lower)} (+ ${stageCount(owned, n, lower, upper)} ${stageCount(owned, n, upper)}))`,
	"unsat",
);

const ranks = problem();
const weight = ranks.fresh("Real"),
	prefix = ranks.fresh("Real"),
	mass = ranks.fresh("Real");
ranks.requireTerm(`(and (> ${weight} 0) (>= ${prefix} 0) (> ${mass} 0))`);
const interval = tailInterval(mass, prefix, weight);
const next = `(+ ${prefix} ${weight})`;
ranks.check(
	"boundary counterexample for strict rank",
	all(equal(prefix, mass), interval.boundary),
	"sat",
);
ranks.check(
	"telescoping tail mass and unique boundary",
	any([
		`(distinct (+ (smaller ${prefix} ${mass}) ${interval.share}) (smaller ${next} ${mass}))`,
		`(distinct (+ ${choose(`(> ${prefix} ${mass})`, "1")} ${choose(interval.boundary, "1")}) ${choose(`(> ${next} ${mass})`, "1")})`,
	]),
	"unsat",
);

const frontier = problem();
function vector() {
	const real = () => frontier.fresh("Real");
	const units = real();
	frontier.requireTerm(`(>= ${units} 0)`);
	return {
		expected: real(),
		worst: real(),
		tail: real(),
		percentile: real(),
		breach: real(),
		units,
		unit: real(),
		mass: "1",
	};
}
const a = vector(),
	b = vector(),
	c = vector();
const equivalent = all(
	...(["worst", "expected", "tail", "percentile", "breach"] as const).map((k) =>
		equal(a[k], b[k]),
	),
	equal(`(> ${a.units} 0)`, `(> ${b.units} 0)`),
	implies(`(> ${a.units} 0)`, equal(a.unit, b.unit)),
);
frontier.check(
	"missing unit cannot cover a measured outcome",
	all(equal(a.units, "0"), `(> ${b.units} 0)`, covers(b, a)),
	"sat",
);
frontier.check(
	"frontier replacement preserves coverage",
	`(not ${all(covers(a, a), implies(all(covers(a, b), covers(b, c)), covers(a, c)), equal(all(covers(a, b), covers(b, a)), equivalent))})`,
	"unsat",
);
console.log(
	stages.prove() + ranks.prove() + frontier.prove(),
	"symbolic purchase, risk and dominance obligations",
);
const piece = tailPortion("cost", "weight", "pivot");
const sorted = tailInterval("mass", "prefix", "weight");
const other = tailPortion("second", "width2", "pivot");
const thresholdProof = readFileSync(
	new URL("TailThreshold.smt2", import.meta.url),
	"utf8",
)
	.replace(
		"@swap",
		all(
			(["high", "covered", "difference"] as const).map((k) =>
				equal(
					`(+ (+ base ${piece[k]}) ${other[k]})`,
					`(+ (+ base ${other[k]}) ${piece[k]})`,
				),
			),
		),
	)
	.replace("@criterion", tailThreshold("strict", "inclusive", "mass"))
	.replace("@total", tailTotal("pivot", "m", "extra"))
	.replace("@share", sorted.share)
	.replace("@crosses", sorted.boundary)
	.replace("@difference", piece.difference)
	.replace("@high", piece.high)
	.replace("@covered", piece.covered);
const solve = (input: string) =>
	execFileSync(process.env.HOBO_Z3 ?? "z3", ["-in", "-T:15"], {
		input,
		encoding: "utf8",
	}).trim();
strictEqual(solve(thresholdProof), "sat\nunsat\nsat\nsat\nsat\nsat");
for (const [from, to] of [
	["(<= strict mass)", "(< strict mass)"],
	["(> inclusive mass)", "(>= inclusive mass)"],
	[piece.high, "weight"],
	[piece.covered, piece.high],
	[piece.difference, "0"],
	["(* pivot m)", "0"],
] as const)
	strictEqual(
		solve(thresholdProof.replace(from, to)).split("\n")[1],
		"sat",
		from,
	);
console.log(
	"Weighted threshold and tail sum agree with sorted risk under arbitrary adjacent swaps and reject six mutations",
);
const meterProof = readFileSync(
	new URL("MeterCertificate.smt2", import.meta.url),
	"utf8",
);
strictEqual(solve(meterProof), "sat\nunsat\nsat\nsat");
for (const [before, after] of [
	["(recent (- start 1))", "(>= (select time (- start 1)) (- now span))"],
	["(and witness (not mismatch))", "(not mismatch)"],
	["(or priorMismatch (distinct actual expected))", "priorMismatch"],
	[
		"(or priorMismatch (distinct actual expected))",
		"(distinct actual expected)",
	],
] as const)
	strictEqual(
		solve(meterProof.replace(before, after)).split("\n")[1],
		"sat",
		before,
	);
console.log(
	"Independent meter windows and nonvacuous equality proved for arbitrary frames",
);
