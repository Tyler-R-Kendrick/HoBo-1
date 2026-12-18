import type { Term as SmtTerm, Value as SmtValue } from "../../../../scripts/checks/smt.mts";
import {
	And,
	Bool,
	Const,
	DeclareSort,
	env,
	eq,
	exit,
	Function,
	Implies,
	IntSort,
	Not,
	print,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	let failed, result, solver;
	const Work = DeclareSort("Work");
	const hash_of = Function("work_hash", Work, IntSort());
	const [quoted, selected, final] = ["quoted", "selected", "final"].map((name) => Const(name, Work)) as [SmtTerm, SmtTerm, SmtTerm];
	const [held, executed, issued, claim_current, effect_current] = ["held", "executed", "issued", "claim_current", "effect_current"].map((name) => Bool(name)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const mutation = (env("YARD_QUOTED_WORK_MUTATION") ?? "");
	const pre_collision = Implies(eq(hash_of(quoted), hash_of(selected)), eq(quoted, selected));
	const post_collision = Implies(eq(hash_of(quoted), hash_of(final)), eq(quoted, final));
	const premise = And((mutation !== "pre_work") ? Implies(held, eq(hash_of(quoted), hash_of(selected))) : true, (mutation !== "hold") ? Implies(executed, held) : true, (mutation !== "claim_plan") ? Implies(executed, claim_current) : true, (mutation !== "effect_plan") ? Implies(executed, effect_current) : true, (mutation !== "issued_effect") ? Implies(issued, executed) : true, (mutation !== "final_work") ? Implies(issued, eq(hash_of(quoted), hash_of(final))) : true, (mutation !== "pre_collision") ? pre_collision : true, (mutation !== "post_collision") ? post_collision : true);
	const obligations: [string, SmtValue][] = [["quoted work held", Implies(held, eq(quoted, selected))], ["provider work funded", Implies(executed, held)], ["plan current at claim", Implies(executed, claim_current)], ["plan current at effect", Implies(executed, effect_current)], ["receipt follows provider effect", Implies(issued, executed)], ["receipt work quoted", Implies(issued, eq(quoted, final))]];
	const witness = new Solver();
	witness.add(premise, held, executed, issued, claim_current, effect_current, eq(quoted, selected), eq(selected, final));
	if (!((await witness.check()) === sat)) throw new Error("no successful funding witness");
	failed = false;
	for (const [label, obligation] of obligations) {
		solver = new Solver();
		solver.add(premise, Not(obligation));
		result = await solver.check();
		if (result === unsat) {
			print(`PASS ${label}`);
		} else {
			print(`FAIL ${label}: ${result} ${(result === sat) ? await solver.model() : await solver.reasonUnknown()}`);
			failed = true;
		}
	}
	print("SCOPE: assumes truthful quote evidence, correct work serialization, pairwise collision resistance and the listed guards; does not prove TypeScript refinement or provider behavior");
	exit(failed ? 1 : 0);
}
