import type { Term as SmtTerm, Value as SmtValue, CheckResult as SmtCheckResult } from "../../../../scripts/checks/smt.mts";
import {
	Bool,
	eq,
	ge,
	gt,
	If,
	Implies,
	Int,
	ne,
	Not,
	Or,
	print,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const [previous, next_value] = [Int("previous"), Int("next_value")] as [SmtTerm, SmtTerm];
	const [own, inherited, selected] = [Bool("own"), Bool("inherited"), Bool("selected")] as [SmtTerm, SmtTerm, SmtTerm];
	const maximum = If(ge(previous, next_value), previous, next_value);
	async function check(name: string, assumptions: SmtValue[], claim: SmtValue, expected: SmtCheckResult) {
		const solver = new Solver();
		solver.add(...assumptions, Not(claim));
		const actual = await solver.check();
		if (ne(actual, expected)) {
			throw new Error(`${name}: expected ${expected}, got ${actual}`);
		}
		print(`${(expected === unsat) ? "Proved" : "Expected counterexample"}: ${name}`);
	}
	await check("maximum retains the previous bound", [], ge(maximum, previous), unsat);
	await check("maximum includes the next sequence", [], ge(maximum, next_value), unsat);
	await check("selection is owned", [eq(selected, own)], Implies(selected, own), unsat);
	await check("overwriting can lose a previous maximum", [gt(previous, next_value)], ge(next_value, previous), sat);
	await check("inherited selection can bypass an own target", [eq(selected, Or(own, inherited))], Implies(selected, own), sat);
}
