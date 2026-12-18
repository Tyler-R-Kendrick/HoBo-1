import type { Value as SmtValue, CheckResult as SmtCheckResult, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	And,
	Bool,
	eq,
	ge,
	gt,
	Ints,
	le,
	ne,
	Not,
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
	const [failed, poisoned, guard, operation] = ["failed", "poisoned", "guard", "operation"].map((n) => Bool(n)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const allowed = Not(And(guard, poisoned));
	await check("a poisoned guarded host refuses a later operation", [failed, poisoned, guard, allowed, operation], unsat);
	await check("without entry guard an operation can follow failure", [failed, poisoned, Not(guard), allowed, operation], sat);
	const [busy, busy_guard, teardown] = ["busy", "busy_guard", "teardown"].map((n) => Bool(n)) as [SmtTerm, SmtTerm, SmtTerm];
	await check("a busy guarded component cannot be torn down", [busy, busy_guard, teardown, Not(And(busy_guard, busy))], unsat);
	await check("without a busy guard teardown can race a call", [busy, Not(busy_guard), teardown, Not(And(busy_guard, busy))], sat);
	const [pending, fence] = Ints("pending fence") as [SmtTerm, SmtTerm];
	await check("settling a call preserves a matching count", [gt(pending, 0), eq(fence, pending), ne(sub(fence, 1), sub(pending, 1))], unsat);
	await check("settling one of two or more leaves a positive fence", [ge(pending, 2), eq(fence, pending), le(sub(fence, 1), 0)], unsat);
	await check("without release the count can differ after settlement", [gt(pending, 0), eq(fence, pending), ne(fence, sub(pending, 1))], sat);
}
