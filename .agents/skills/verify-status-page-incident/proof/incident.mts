import type { Value as SmtValue, CheckResult as SmtCheckResult, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	Bool,
	eq,
	ge,
	If,
	Ints,
	lt,
	ne,
	Not,
	Or,
	print,
	sat,
	Solver,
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
	const opened = Bool("opened");
	const [first, stored, incoming, current_rank, incoming_rank] = Ints("first stored incoming current_rank incoming_rank") as [SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const prior_invariant = Or(Not(opened), eq(stored, first));
	const next_first = If(opened, first, incoming);
	const next_impact = If(opened, stored, incoming);
	await check("opening preserves the first-impact invariant", [prior_invariant, ne(next_impact, next_first)], unsat);
	await check("replacing a duplicate can change the first impact", [opened, prior_invariant, ne(incoming, next_first)], sat);
	const advanced = If(ge(incoming_rank, current_rank), incoming_rank, current_rank);
	await check("a ranked lifecycle does not regress", [lt(advanced, current_rank)], unsat);
	await check("accepting an earlier state can regress the lifecycle", [lt(incoming_rank, current_rank)], sat);
}
