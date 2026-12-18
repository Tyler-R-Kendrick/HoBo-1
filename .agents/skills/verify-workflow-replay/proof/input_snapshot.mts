import type { Term as SmtTerm, Value as SmtValue, CheckResult as SmtCheckResult } from "../../../../scripts/checks/smt.mts";
import {
	And,
	at,
	Bool,
	eq,
	Implies,
	ne,
	Not,
	print,
	sat,
	Solver,
	String,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const [original, journal, effect] = [String("original"), String("journal"), String("effect")] as [SmtTerm, SmtTerm, SmtTerm];
	const [valid, ran] = [Bool("valid"), Bool("ran")] as [SmtTerm, SmtTerm];
	const guards = [eq(journal, original), Implies(ran, eq(effect, original)), Implies(ran, valid)];
	const properties = [Implies(ran, eq(effect, journal)), Implies(ran, valid)];
	async function check(name: string, assumptions: SmtValue[], claim: SmtValue, wanted: SmtCheckResult) {
		const solver = new Solver();
		solver.add(...assumptions, Not(claim));
		const actual = await solver.check();
		if (ne(actual, wanted)) {
			throw new Error(`${name}: expected ${wanted}, got ${actual}`);
		}
		print(`${(wanted === unsat) ? "Proved" : "Expected counterexample"}: ${name}`);
	}
	await check("captured work matches journal", guards, at(properties, 0), unsat);
	await check("executed input is reproducible", guards, Implies(ran, And(valid, eq(effect, journal))), unsat);
	await check("missing input snapshot", [at(guards, 0), at(guards, 2)], at(properties, 0), sat);
	await check("missing input validation", [at(guards, 0), at(guards, 1)], at(properties, 1), sat);
}
