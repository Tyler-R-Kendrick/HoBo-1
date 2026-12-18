import type { Value as SmtValue, CheckResult as SmtCheckResult, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	Bool,
	If,
	Ints,
	ne,
	Not,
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
	const [before, edited] = Ints("before edited") as [SmtTerm, SmtTerm];
	const copied = Bool("copied");
	const after = If(copied, before, edited);
	await check("editing a detached view preserves stored state", [copied, ne(after, before)], unsat);
	await check("editing an aliased view can change stored state", [Not(copied), ne(edited, before), ne(after, before)], sat);
}
