import type { Value as SmtValue, CheckResult as SmtCheckResult, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	add,
	bor,
	eq,
	ge,
	gt,
	If,
	Ints,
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
	const [old, source] = Ints("old source") as [SmtTerm, SmtTerm];
	const limit = 9007199254740991;
	const maximum = If(gt(old, source), old, source);
	const assumptions = [ge(old, 0), ge(source, 0), lt(old, limit), lt(source, limit)];
	await check("replacement clock advances beyond both inputs", add(assumptions, [bor(le(add(maximum, 1), old), le(add(maximum, 1), source))]), unsat);
	await check("guarded replacement remains within the safe integer range", add(assumptions, [gt(add(maximum, 1), limit)]), unsat);
	await check("an exhausted source prevents a safe replacement clock", [ge(old, 0), le(old, limit), eq(source, limit), gt(add(maximum, 1), limit)], sat);
}
