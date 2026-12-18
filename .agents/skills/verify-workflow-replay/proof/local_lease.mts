import type { Term as SmtTerm, Value as SmtValue } from "../../../../scripts/checks/smt.mts";
import {
	And,
	Bool,
	eq,
	ge,
	gt,
	Implies,
	Int,
	ne,
	Not,
	print,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const [first, retry, owner] = [Int("first"), Int("retry"), Int("owner")] as [SmtTerm, SmtTerm, SmtTerm];
	const pending = Int("pending");
	const [first_live, retry_live, finished] = [Bool("first_live"), Bool("retry_live"), Bool("finished")] as [SmtTerm, SmtTerm, SmtTerm];
	async function check(name: string, assumptions: SmtValue[], claim: SmtValue, expected = unsat) {
		const solver = new Solver();
		solver.add(...assumptions, Not(claim));
		const actual = await solver.check();
		if (ne(actual, expected)) {
			throw new Error(`${name}: expected ${expected}, got ${actual}`);
		}
		print(`${(expected === unsat) ? "Proved" : "Expected counterexample"}: ${name}`);
	}
	const owners = [ne(first, retry), Implies(first_live, eq(owner, first)), Implies(retry_live, eq(owner, retry))];
	await check("distinct live executions cannot share one owner", owners, Not(And(first_live, retry_live)));
	await check("missing ownership guard", owners.slice(0, -1), Not(And(first_live, retry_live)), sat);
	const drop = And(finished, eq(pending, 0));
	await check("a positive pending count keeps the lease", [ge(pending, 0), gt(pending, 0)], Not(drop));
	const early_drop = finished;
	await check("releasing at parent exit can drop a live command", [gt(pending, 0)], Not(early_drop), sat);
}
