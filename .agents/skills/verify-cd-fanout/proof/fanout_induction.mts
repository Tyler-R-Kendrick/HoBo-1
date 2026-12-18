import type { Value as SmtValue, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	add,
	And,
	Bool,
	env,
	eq,
	exit,
	ge,
	gt,
	If,
	Implies,
	Ints,
	le,
	lt,
	Not,
	Or,
	print,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const [mandatory, succeeded, production] = Ints("mandatory succeeded production") as [SmtTerm, SmtTerm, SmtTerm];
	const [mandatory_failures, starts] = Ints("mandatory_failures starts") as [SmtTerm, SmtTerm];
	const halted = Bool("halted");
	const started = Bool("started");
	const catchup = Bool("catchup");
	function invariant(successes: SmtValue, starts: SmtValue) {
		return And(ge(mandatory, 0), ge(successes, 0), le(successes, mandatory), ge(starts, 0), Or(eq(starts, 0), eq(successes, mandatory)));
	}
	async function prove(name: string, assumptions: SmtValue[], conclusion: SmtValue) {
		const witness = new Solver();
		witness.add(...assumptions);
		if ((await witness.check()) !== sat) {
			throw new Error(`${name}: assumptions are unsatisfiable or unknown`);
		}
		const solver = new Solver();
		solver.add(...assumptions, Not(conclusion));
		const result = await solver.check();
		if (result !== unsat) {
			print(`FAIL ${name}: ${result}`);
			if (result === sat) {
				print(await solver.model());
			}
			return false;
		}
		print(`PASS ${name}: all integers satisfying the assumptions`);
		return true;
	}
	const state = invariant(succeeded, production);
	const start = [state, Not(halted)];
	if (env("FANOUT_PROOF_MUTATION") !== "omit-pilot-gate") {
		start.push(eq(succeeded, mandatory));
	}
	const catchup_start = [state, Not(halted), catchup];
	if (env("FANOUT_PROOF_MUTATION") !== "omit-catchup-gate") {
		catchup_start.push(eq(succeeded, mandatory));
	}
	const halt_guard = [];
	if (env("FANOUT_PROOF_MUTATION") !== "omit-halt-guard") {
		halt_guard.push(Implies(started, Not(halted)));
	}
	const failure_guard = [];
	if (env("FANOUT_PROOF_MUTATION") !== "omit-mandatory-failure-guard") {
		failure_guard.push(Implies(started, eq(mandatory_failures, 0)));
	}
	const checks = [await prove("new fanout", [ge(mandatory, 0)], invariant(0, 0)), await prove("mandatory camp succeeds", [state, lt(succeeded, mandatory)], invariant(add(succeeded, 1), production)), await prove("production starts only after mandatory success", start, invariant(succeeded, add(production, 1))), await prove("catch-up production starts only after mandatory success", catchup_start, invariant(succeeded, add(production, 1))), await prove("halt prevents a new start", [state, ...halt_guard], Implies(halted, eq(If(started, add(production, 1), production), production))), await prove("mandatory failure prevents a new start", [state, ge(mandatory_failures, 0), ge(starts, 0), ...failure_guard], Implies(gt(mandatory_failures, 0), eq(If(started, add(starts, 1), starts), starts))), await prove("halt, resume or idle retain progress", [state], invariant(succeeded, production))];
	print("SCOPE: assumes monotone pilot success within one run, accurate failure counts, gates in both modes, and atomic scheduling");
	exit(checks.every(Boolean) ? 0 : 1);
}
