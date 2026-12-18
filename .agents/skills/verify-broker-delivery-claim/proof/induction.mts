import type { Value as SmtValue, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	add,
	And,
	Bool,
	env,
	eq,
	exit,
	ge,
	Implies,
	Int,
	le,
	Not,
	Or,
	print,
	range,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	let failed, solver, witness;
	const [phase, after, count, next_count] = ["phase", "after", "count", "next_count"].map((n) => Int(n)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const [authentic, fresh, context] = ["authentic", "fresh", "context"].map((n) => Bool(n)) as [SmtTerm, SmtTerm, SmtTerm];
	const mutation = (env("BROKER_DELIVERY_PROOF_MUTATION") ?? "");
	const [READY, VALIDATING, SUBMITTING, COMPLETED, UNCERTAIN] = range(5) as [number, number, number, number, number];
	function inv(p: SmtValue, n: SmtValue) {
		return And(ge(p, READY), le(p, UNCERTAIN), ge(n, 0), le(n, 1), Implies(eq(n, 1), Or(eq(p, SUBMITTING), eq(p, COMPLETED), eq(p, UNCERTAIN))));
	}
	const transition = Or(And(eq(phase, READY), eq(after, VALIDATING), eq(next_count, count)), And(eq(phase, VALIDATING), eq(after, READY), eq(next_count, count)), And(eq(phase, VALIDATING), eq(after, SUBMITTING), eq(next_count, add(count, 1))), And(eq(phase, SUBMITTING), Or(eq(after, COMPLETED), eq(after, UNCERTAIN)), eq(next_count, count)), And(eq(phase, after), eq(next_count, count)), And(mutation === "retry", Or(eq(phase, COMPLETED), eq(phase, UNCERTAIN)), eq(after, READY), eq(next_count, count)));
	const guard = And((mutation !== "origin") ? authentic : true, (mutation !== "fresh") ? fresh : true, (mutation !== "context") ? context : true);
	const obligations: [string, SmtValue, SmtValue][] = [["initial state", And(eq(phase, READY), eq(count, 0)), inv(phase, count)], ["count and claim preserved", And(inv(phase, count), transition), inv(after, next_count)], ["dispatch origin", guard, authentic], ["dispatch freshness", guard, fresh], ["dispatch context", guard, context]];
	failed = false;
	for (const [label, premise, conclusion] of obligations) {
		witness = new Solver();
		witness.add(premise);
		if (!((await witness.check()) === sat)) throw new Error(`vacuous obligation: ${label}`);
		solver = new Solver();
		solver.add(premise, Not(conclusion));
		if ((await solver.check()) !== unsat) {
			print(`FAIL ${label}: ${await solver.model()}`);
			failed = true;
		} else {
			print(`PASS ${label}: all modeled inputs satisfying the premises`);
		}
	}
	print("SCOPE: one process, truthful quote and origin checks, no durable state, receiver, caller identity, clock or TypeScript refinement proof");
	exit(failed ? 1 : 0);
}
