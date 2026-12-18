import type { Value as SmtValue, CheckResult as SmtCheckResult, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	add,
	eq,
	ge,
	gt,
	Ints,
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
	const [start, count, live, replay] = Ints("start count live replay") as [SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	await check("matching event counts yield matching revisions", [ge(start, 0), ge(count, 0), eq(live, add(start, count)), eq(replay, add(start, count)), ne(live, replay)], unsat);
	await check("omitting a live tick causes revision divergence", [ge(start, 0), gt(count, 0), eq(live, sub(add(start, count), 1)), eq(replay, add(start, count)), ne(live, replay)], sat);
}
