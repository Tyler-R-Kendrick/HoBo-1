import type { Value as SmtValue, CheckResult as SmtCheckResult, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	Consts,
	IntSort,
	IsSubset,
	ne,
	Not,
	print,
	sat,
	SetIntersect,
	SetSort,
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
	const [before, requested] = Consts("before requested", SetSort(IntSort())) as [SmtTerm, SmtTerm];
	const after = SetIntersect(before, requested);
	await check("intersection never adds a verb", [Not(IsSubset(after, before))], unsat);
	await check("intersection includes only requested verbs", [Not(IsSubset(after, requested))], unsat);
	await check("using the requested set alone can widen authority", [Not(IsSubset(requested, before))], sat);
}
