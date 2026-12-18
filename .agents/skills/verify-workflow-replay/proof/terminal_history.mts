import type { Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	Bool,
	ge,
	gt,
	Implies,
	Int,
	Not,
	print,
	sat,
	Solver,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	let solver;
	const [facts, returned] = [Int("facts"), Bool("returned")] as [SmtTerm, SmtTerm];
	const claim = Implies(gt(facts, 1), Not(returned));
	solver = new Solver();
	solver.add(ge(facts, 0), gt(facts, 1), returned);
	if ((await solver.check()) !== sat) {
		throw new Error("expected counterexample when duplicate terminal facts return");
	}
	print("Expected counterexample: accepting duplicate terminal facts");
	solver = new Solver();
	solver.add(ge(facts, 0), Not(claim));
	if ((await solver.check()) !== sat) {
		throw new Error("duplicate terminal refusal should be refutable without the guard");
	}
	print("Confirmed: duplicate terminal refusal is not a tautology without enforcement");
}
