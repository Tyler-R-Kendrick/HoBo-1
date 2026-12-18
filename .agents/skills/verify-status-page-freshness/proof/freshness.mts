import type { Value as SmtValue, CheckResult as SmtCheckResult, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	And,
	eq,
	ge,
	gt,
	Ints,
	le,
	ne,
	Not,
	print,
	sat,
	Solver,
	sub,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	async function check(name: string, assumptions: SmtValue[], expected: SmtCheckResult) {
		const solver = new Solver();
		solver.add(...assumptions);
		const actual = await solver.check();
		if (ne(actual, expected)) {
			throw new Error(`${name}: expected ${expected}, got ${actual}`);
		}
		print(`${(expected === unsat) ? "Proved" : "Expected counterexample"}: ${name}`);
	}
	const [now, signal, budget] = Ints("now signal budget") as [SmtTerm, SmtTerm, SmtTerm];
	const age = sub(now, signal);
	const fresh = And(ge(age, 0), le(age, budget));
	await check("a fresh signal is not in the future", [fresh, gt(signal, now)], unsat);
	await check("a fresh signal is not beyond its budget", [fresh, gt(age, budget)], unsat);
	await check("omitting the lower bound admits a future signal", [le(age, budget), gt(signal, now), ge(budget, 0)], sat);
	await check("omitting the upper bound admits an expired signal", [ge(age, 0), gt(age, budget), ge(budget, 0)], sat);
	await check("the signal is fresh at age zero with a nonnegative budget", [ge(budget, 0), eq(age, 0), Not(fresh)], unsat);
	await check("the signal is fresh at its budget boundary", [ge(budget, 0), eq(age, budget), Not(fresh)], unsat);
}
