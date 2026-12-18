import type { Value as SmtValue, CheckResult as SmtCheckResult, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	And,
	Bool,
	eq,
	If,
	ne,
	Not,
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
	const [loaded, loading, guard_loaded, guard_loading] = ["loaded", "loading", "guard_loaded", "guard_loading"].map((n) => Bool(n)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const accepted = And(Not(And(guard_loaded, loaded)), Not(And(guard_loading, loading)));
	await check("both guards refuse any occupied identity", [guard_loaded, guard_loading, accepted, loaded], unsat);
	await check("both guards refuse a concurrent construction", [guard_loaded, guard_loading, accepted, loading], unsat);
	await check("without the loading guard a reentrant attempt is admitted", [guard_loaded, Not(guard_loading), loading, Not(loaded), accepted], sat);
	const [matching, check_identity, accepted_instance] = ["matching", "check_identity", "accepted_instance"].map((n) => Bool(n)) as [SmtTerm, SmtTerm, SmtTerm];
	await check("identity check prevents accepting a mismatch", [check_identity, eq(accepted_instance, If(check_identity, matching, true)), accepted_instance, Not(matching)], unsat);
	await check("without identity checking a mismatch is admitted", [Not(check_identity), eq(accepted_instance, If(check_identity, matching, true)), accepted_instance, Not(matching)], sat);
}
