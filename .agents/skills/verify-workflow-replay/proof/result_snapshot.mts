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
	const [captured, recorded, returned] = [String("captured"), String("recorded"), String("returned")] as [SmtTerm, SmtTerm, SmtTerm];
	const [valid, completed] = [Bool("valid"), Bool("completed")] as [SmtTerm, SmtTerm];
	const assumptions = [Implies(completed, valid), Implies(completed, eq(recorded, captured)), Implies(completed, eq(returned, captured))];
	const claims = [Implies(completed, valid), Implies(completed, eq(returned, recorded))];
	async function check(name: string, constraints: SmtValue[], claim: SmtValue, wanted: SmtCheckResult) {
		const solver = new Solver();
		solver.add(...constraints, Not(claim));
		const actual = await solver.check();
		if (ne(actual, wanted)) {
			throw new Error(`${name}: expected ${wanted}, got ${actual}`);
		}
		print(`${(wanted === unsat) ? "Proved" : "Expected counterexample"}: ${name}`);
	}
	await check("returned result matches record", assumptions, at(claims, 1), unsat);
	await check("completed ties capture to record and return", assumptions, Implies(completed, And(eq(recorded, captured), eq(returned, captured))), unsat);
	await check("missing result validation", assumptions.slice(1), at(claims, 0), sat);
	await check("returning the mutable source", assumptions.slice(0, 2), at(claims, 1), sat);
}
