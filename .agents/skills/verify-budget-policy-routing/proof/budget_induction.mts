import type { Value as SmtValue, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	add,
	And,
	env,
	eq,
	exit,
	ge,
	gt,
	le,
	Not,
	print,
	Real,
	sat,
	Solver,
	sub,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const [cap, spent, held, quote, released, actual] = ["cap", "spent", "held", "quote", "released", "actual"].map((name) => Real(name)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	function invariant(new_spent: SmtValue, new_held: SmtValue) {
		return And(ge(cap, 0), ge(new_spent, 0), ge(new_held, 0), le(add(new_spent, new_held), cap));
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
		print(`PASS ${name}: all exact real values satisfying the assumptions`);
		return true;
	}
	const base = [ge(cap, 0)];
	const state = invariant(spent, held);
	const mutation = env("BUDGET_PROOF_MUTATION") === "omit-reserve-budget-guard";
	const reserve = [state, ge(quote, 0)];
	if (!mutation) {
		reserve.push(le(quote, sub(sub(cap, spent), held)));
	}
	const checks = [await prove("initial state", base, invariant(0, 0)), await prove("admission", reserve, invariant(spent, add(held, quote))), await prove("release pending hold", [state, ge(released, 0), le(released, held)], invariant(spent, sub(held, released))), await prove("settle within hold", [state, ge(released, 0), le(released, held), ge(actual, 0), le(actual, released)], invariant(add(spent, actual), sub(held, released))), await prove("positive quote cannot fit zero budget", [state, eq(cap, 0), gt(quote, 0)], Not(le(quote, sub(sub(cap, spent), held))))];
	const overrun_outside_inductive_cap = new Solver();
	overrun_outside_inductive_cap.add(state, gt(released, 0), le(released, held), gt(actual, released), gt(sub(add(add(spent, actual), held), released), cap));
	if ((await overrun_outside_inductive_cap.check()) !== sat) {
		throw new Error("expected an unbounded-cost overrun counterexample");
	}
	print("SCOPE: actual cost above a hold can exceed the cap; it is not covered");
	exit(checks.every(Boolean) ? 0 : 1);
}
