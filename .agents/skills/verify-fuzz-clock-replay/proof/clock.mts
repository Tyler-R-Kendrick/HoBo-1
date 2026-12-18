import type { Value as SmtValue, CheckResult as SmtCheckResult, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	bor,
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
	const [old, assigned, replayed] = Ints("old assigned replayed") as [SmtTerm, SmtTerm, SmtTerm];
	const limit = 9007199254740991;
	await check("guarded assignments do not rewind or exceed the safe range", [ge(old, 0), le(old, limit), ge(assigned, old), le(assigned, limit), bor(lt(assigned, old), gt(assigned, limit))], unsat);
	await check("replaying the recorded assignment preserves its value", [ge(assigned, 0), le(assigned, limit), eq(replayed, assigned), ne(replayed, assigned)], unsat);
	await check("an unguarded assignment can rewind", [gt(old, 0), ge(assigned, 0), lt(assigned, old)], sat);
}
