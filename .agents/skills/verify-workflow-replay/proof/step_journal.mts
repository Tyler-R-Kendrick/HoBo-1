import type { Term as SmtTerm, Value as SmtValue, CheckResult as SmtCheckResult } from "../../../../scripts/checks/smt.mts";
import {
	Bool,
	eq,
	ge,
	gt,
	Implies,
	Int,
	le,
	ne,
	Not,
	print,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const [max_index, consumed, failure_index] = [Int("max_index"), Int("consumed"), Int("failure_index")] as [SmtTerm, SmtTerm, SmtTerm];
	const [terminal, completed, caught] = [Bool("terminal"), Bool("completed"), Bool("caught")] as [SmtTerm, SmtTerm, SmtTerm];
	async function check(label: string, guards: SmtValue[], claim: SmtValue, expected: SmtCheckResult) {
		const solver = new Solver();
		solver.add(...guards, Not(claim));
		const result = await solver.check();
		if (ne(result, expected)) {
			throw new Error(`${label}: expected ${expected}, got ${result}`);
		}
		print(`${label}: ${result}`);
	}
	await check("terminal requires every recorded outcome to be consumed", [Implies(terminal, gt(consumed, max_index))], Implies(terminal, gt(consumed, max_index)), unsat);
	await check("missing consumption guard permits a terminal with pending outcomes", [terminal, le(consumed, max_index)], Implies(terminal, gt(consumed, max_index)), sat);
	await check("completion after replayed failure requires the failure to be caught", [ge(failure_index, 0), le(failure_index, max_index), Implies(completed, gt(consumed, max_index)), Implies(gt(consumed, failure_index), caught)], Implies(completed, caught), unsat);
	const solver = new Solver();
	solver.add(eq(failure_index, 0), eq(max_index, 1), eq(consumed, 2), caught, completed);
	if ((await solver.check()) !== sat) {
		throw new Error("caught failure followed by compensation must be possible");
	}
	print("caught failure followed by compensation: sat");
}
