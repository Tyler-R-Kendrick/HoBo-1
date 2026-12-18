import type { Value as SmtValue, CheckResult as SmtCheckResult, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	eq,
	ge,
	If,
	Ints,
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
	const [current, incoming, current_label, incoming_label] = Ints("current incoming current_label incoming_label") as [SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const newest = ge(incoming, current);
	const next_time = If(newest, incoming, current);
	const next_label = If(newest, incoming_label, current_label);
	await check("the selected measurement timestamp does not regress", [lt(next_time, current)], unsat);
	await check("an older measurement preserves the current label", [lt(incoming, current), ne(next_label, current_label)], unsat);
	await check("a tied measurement selects the incoming label", [eq(incoming, current), ne(next_label, incoming_label)], unsat);
	await check("without the older guard the label can change", [lt(incoming, current), ne(incoming_label, current_label)], sat);
}
