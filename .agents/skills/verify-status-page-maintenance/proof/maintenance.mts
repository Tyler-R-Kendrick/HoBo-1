import type { Value as SmtValue, CheckResult as SmtCheckResult, Term as SmtTerm, Sort as SmtSort } from "../../../../scripts/checks/smt.mts";
import {
	Bool,
	Const,
	EnumSort,
	eq,
	ge,
	If,
	ne,
	Not,
	Or,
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
	const [State, [scheduled, progress, completed, canceled]] = EnumSort("State", ["scheduled", "progress", "completed", "canceled"]) as [SmtSort, [SmtTerm, SmtTerm, SmtTerm, SmtTerm]];
	const [current, incoming] = [Const("current", State), Const("incoming", State)] as [SmtTerm, SmtTerm];
	const terminal = Or(eq(current, completed), eq(current, canceled));
	function rank(state: SmtValue) {
		return If(eq(state, scheduled), 0, If(eq(state, progress), 1, 2));
	}
	const ranked = If(ge(rank(incoming), rank(current)), incoming, current);
	const after = If(terminal, current, ranked);
	await check("a terminal outcome cannot change", [terminal, ne(after, current)], unsat);
	await check("rank alone can change a terminal outcome", [terminal, ne(ranked, current)], sat);
	const [remembered, retained] = [Bool("remembered"), Bool("retained")] as [SmtTerm, SmtTerm];
	const visible = If(remembered, retained, false);
	await check("a recorded pending fact is available at scheduling", [remembered, retained, Not(visible)], unsat);
	await check("discarding a pending fact loses it at scheduling", [Not(remembered), retained, Not(visible)], sat);
}
