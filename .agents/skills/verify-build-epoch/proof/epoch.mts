import type { Value as SmtValue, CheckResult as SmtCheckResult, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	add,
	div,
	ge,
	gt,
	Ints,
	le,
	lt,
	mul,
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
	const [seconds, fraction] = Ints("seconds fraction") as [SmtTerm, SmtTerm];
	const limit = 8640000000000;
	const max_safe = 9007199254740991;
	await check("accepted numeric seconds convert to an exactly representable integer millisecond", [ge(seconds, 0), le(seconds, limit), gt(mul(seconds, 1000), max_safe)], unsat);
	await check("integer division recovers accepted whole seconds", [ge(seconds, 0), le(seconds, limit), ne(div(mul(seconds, 1000), 1000), seconds)], unsat);
	await check("fractional milliseconds round down to their second", [ge(seconds, 0), le(seconds, 253402387139), ge(fraction, 0), lt(fraction, 1000), ne(div(add(mul(seconds, 1000), fraction), 1000), seconds)], unsat);
	await check("unbounded numeric seconds can exceed the exact integer range", [gt(seconds, limit), gt(mul(seconds, 1000), max_safe)], sat);
}
