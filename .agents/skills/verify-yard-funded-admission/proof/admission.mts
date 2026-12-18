import type { Value as SmtValue } from "../../../../scripts/checks/smt.mts";
import type { Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	add,
	And,
	Bool,
	env,
	exit,
	Implies,
	Not,
	print,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	let failed, result, solver;
	const names = ["selection", "gate_quote", "gate_context", "hold_quote", "hold_context", "fresh", "final_context"];
	const flags = Object.fromEntries(names.map((name) => [name, Bool(name)]));
	const [committed, held] = [Bool("committed"), Bool("held")] as [SmtTerm, SmtTerm];
	const mutation = (env("YARD_FUNDED_PROOF_MUTATION") ?? "");
	const premise = And(...Object.entries(flags).map(([name, flag]) => (mutation !== name) ? flag : true), (mutation !== "hold") ? Implies(committed, held) : true);
	const obligations: [string, SmtValue][] = add(Object.entries(flags), [["retained hold", Implies(committed, held)]]);
	const witness = new Solver();
	witness.add(premise, committed);
	if (!((await witness.check()) === sat)) throw new Error("vacuous committed-hold premise");
	failed = false;
	for (const [label, conclusion] of obligations) {
		solver = new Solver();
		solver.add(premise, Not(conclusion));
		result = await solver.check();
		if (result !== unsat) {
			print(`FAIL ${label}: ${result} ${(result === sat) ? await solver.model() : await solver.reasonUnknown()}`);
			failed = true;
		} else {
			print(`PASS ${label}: the stated guard implies the property`);
		}
	}
	print("SCOPE: assumes trusted quote and policy evidence, atomic durable reservation and correct context snapshots; does not prove TypeScript refinement or external billing");
	exit(failed ? 1 : 0);
}
