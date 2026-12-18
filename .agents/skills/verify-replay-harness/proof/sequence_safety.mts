import type { Value as SmtValue, CheckResult as SmtCheckResult } from "../../../../scripts/checks/smt.mts";
import {
	And,
	ge,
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
	const value = Int("value");
	const limit = 9007199254740991;
	const lower = ge(value, 0);
	const upper = le(value, limit);
	const safe = And(lower, upper);
	async function check(name: string, assumptions: SmtValue[], claim: SmtValue, expected: SmtCheckResult) {
		const solver = new Solver();
		solver.add(...assumptions, Not(claim));
		const actual = await solver.check();
		if (ne(actual, expected)) {
			throw new Error(`${name}: expected ${expected}, got ${actual}`);
		}
		print(`${(expected === unsat) ? "Proved" : "Expected counterexample"}: ${name}`);
	}
	await check("accepted position lies within safe bounds", [lower, upper], safe, unsat);
	await check("missing lower bound permits a negative position", [upper], safe, sat);
	await check("missing upper bound permits an unsafe position", [lower], safe, sat);
}
