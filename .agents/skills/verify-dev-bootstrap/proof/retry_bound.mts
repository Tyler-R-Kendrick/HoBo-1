import type { Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	add,
	ge,
	Int,
	le,
	lt,
	ne,
	Not,
	print,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	let expected, solver;
	const [attempts, limit] = [Int("attempts"), Int("limit")] as [SmtTerm, SmtTerm];
	const initial = new Solver();
	initial.add(ge(limit, 1), Not(le(0, limit)));
	if ((await initial.check()) !== unsat) {
		throw new Error("the initial retry count must be in range");
	}
	print("Proved: the initial retry count is in range");
	const claim = le(add(attempts, 1), limit);
	for (const guarded of [true, false]) {
		solver = new Solver();
		solver.add(ge(limit, 1), ge(attempts, 0));
		if (guarded) {
			solver.add(lt(attempts, limit));
		}
		solver.add(Not(claim));
		expected = guarded ? unsat : sat;
		if (ne(await solver.check(), expected)) {
			throw new Error("unexpected retry-bound result");
		}
		print(guarded ? "Proved: a guarded retry stays within its limit" : "Expected counterexample: retry without a bound");
	}
}
