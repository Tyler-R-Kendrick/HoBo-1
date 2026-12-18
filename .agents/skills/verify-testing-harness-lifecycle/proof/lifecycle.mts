import type { Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	And,
	Bool,
	eq,
	Implies,
	ne,
	Not,
	Or,
	print,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	let result, solver;
	const [old, new_, closed] = ["old", "new", "closed"].map((n) => Bool(n)) as [SmtTerm, SmtTerm, SmtTerm];
	const [old1, new1, closed1] = ["old1", "new1", "closed1"].map((n) => Bool(n)) as [SmtTerm, SmtTerm, SmtTerm];
	const inv = And(Implies(old, Not(closed)), Implies(new_, closed), Not(And(old, new_)));
	const inv1 = And(Implies(old1, Not(closed1)), Implies(new1, closed1), Not(And(old1, new1)));
	const initial = And(Not(old), Not(new_), Not(closed));
	const start = And(Not(old), Not(new_), Not(closed), old1, Not(new1), Not(closed1));
	const close = And(old, Not(old1), eq(new1, new_), closed1);
	const wait = And(eq(old1, old), eq(new1, new_), eq(closed1, closed));
	const restart = And(closed, eq(old1, old), new1, eq(closed1, closed));
	for (const [name, formula, expected] of [["initial state satisfies exclusion", And(initial, Not(inv)), unsat], ["guarded transitions preserve exclusion", And(inv, Or(start, close, wait, restart), Not(inv1)), unsat], ["an unfenced replacement can overlap the old deployment", And(inv, old, Not(closed), eq(old1, old), new1, eq(closed1, closed), Not(inv1)), sat]] as const) {
		solver = new Solver();
		solver.add(formula);
		result = await solver.check();
		if (ne(result, expected)) {
			throw new Error(`${name}: expected ${expected}, got ${result}`);
		}
		print(`${(expected === unsat) ? "Proved" : "Expected counterexample"}: ${name}`);
	}
}
