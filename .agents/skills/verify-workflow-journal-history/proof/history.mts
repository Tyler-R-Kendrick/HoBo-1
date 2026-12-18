import type { Value as SmtValue, CheckResult as SmtCheckResult, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	add,
	eq,
	ge,
	gt,
	Ints,
	le,
	lt,
	ne,
	print,
	sat,
	Solver,
	sub,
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
	const [i, j, seq_i, seq_j] = Ints("i j seq_i seq_j") as [SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const order = [ge(i, 0), gt(j, i), eq(seq_i, add(i, 1)), eq(seq_j, add(j, 1))];
	await check("contiguous positions strictly increase for arbitrary indices", add(order, [le(seq_j, seq_i)]), unsat);
	await check("contiguous positions have exactly the corresponding distance", add(order, [ne(sub(seq_j, seq_i), sub(j, i))]), unsat);
	await check("without the second position check a gap is possible", [ge(i, 0), gt(j, i), eq(seq_i, add(i, 1)), gt(seq_j, add(j, 1))], sat);
	const [terminal, last] = Ints("terminal last") as [SmtTerm, SmtTerm];
	await check("a terminal with no following index is the last record", [ge(terminal, 0), le(terminal, last), gt(add(terminal, 1), last), ne(terminal, last)], unsat);
	await check("without the terminal check a following record is possible", [ge(terminal, 0), lt(terminal, last)], sat);
}
