import type { Value as SmtValue, CheckResult as SmtCheckResult } from "../../../../scripts/checks/smt.mts";
import {
	add,
	eq,
	ge,
	gt,
	Int,
	le,
	lt,
	ne,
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
	const clock = Int("clock");
	const limit = 9007199254740991;
	await check("a guarded increment remains an exact nonnegative integer", [ge(clock, 0), lt(clock, limit), gt(add(clock, 1), limit)], unsat);
	await check("a guarded increment strictly advances", [ge(clock, 0), lt(clock, limit), le(add(clock, 1), clock)], unsat);
	await check("an unguarded increment can exceed the safe integer range", [eq(clock, limit), gt(add(clock, 1), limit)], sat);
}
