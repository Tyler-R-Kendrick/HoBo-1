import type { Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	band,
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
	let solver;
	const [first, second] = [String("first"), String("second")] as [SmtTerm, SmtTerm];
	solver = new Solver();
	solver.add(eq(Concat("run/", first), Concat("run/", second)), ne(first, second));
	if ((await solver.check()) !== unsat) {
		throw new Error("equal prefixed strings must have equal IDs");
	}
	print("Proved: a shared stream prefix preserves string identity");
	const [primitive, nonempty, admitted] = [Bool("primitive"), Bool("nonempty"), Bool("admitted")] as [SmtTerm, SmtTerm, SmtTerm];
	const claim = Implies(admitted, band(primitive, nonempty));
	solver = new Solver();
	solver.add(admitted, Not(primitive));
	if ((await solver.check()) !== sat) {
		throw new Error("expected counterexample when admitted IDs skip primitive guard");
	}
	print("Expected counterexample: missing run-ID guard");
	const [proxy, inspected] = [Bool("proxy"), Bool("inspected")] as [SmtTerm, SmtTerm];
	const inspection_claim = Implies(proxy, Not(inspected));
	solver = new Solver();
	solver.add(proxy, inspected);
	if ((await solver.check()) !== sat) {
		throw new Error("expected counterexample when proxy IDs are inspected");
	}
	print("Expected counterexample: inspecting a proxy ID");
}
