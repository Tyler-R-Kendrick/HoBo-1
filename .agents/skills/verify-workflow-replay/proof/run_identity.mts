import type { Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	Bool,
	Concat,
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
	let expected, solver;
	const [first, retry] = [String("first"), String("retry")] as [SmtTerm, SmtTerm];
	solver = new Solver();
	solver.add(eq(Concat("run/", first), Concat("run/", retry)), ne(first, retry));
	if ((await solver.check()) !== unsat) {
		throw new Error("equal prefixed string streams must have equal keys");
	}
	print("Proved: a shared stream prefix preserves string identity");
	const [valid, same_key, same_stream] = [Bool("valid"), Bool("same_key"), Bool("same_stream")] as [SmtTerm, SmtTerm, SmtTerm];
	for (const omit of [false, true]) {
		solver = new Solver();
		solver.add(Implies(valid, eq(same_key, same_stream)));
		solver.add(Not(same_key), same_stream);
		if (!omit) {
			solver.add(valid);
		}
		expected = omit ? sat : unsat;
		if (ne(await solver.check(), expected)) {
			throw new Error("unexpected identity-guard result");
		}
		print(omit ? "Expected counterexample: missing primitive-string guard" : "Proved: a valid distinct key cannot alias the active stream");
	}
}
