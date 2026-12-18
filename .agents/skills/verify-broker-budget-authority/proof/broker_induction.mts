import type { Value as SmtValue, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	add,
	And,
	env,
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
	let admission_offset;
	const [cap, spent, held, unresolved, recovery, external, quote, released, actual] = ["cap", "spent", "held", "unresolved", "recovery", "external", "quote", "released", "actual"].map((name) => Real(name)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const offsets = add(add(unresolved, recovery), external);
	function invariant(new_spent: SmtValue, new_held: SmtValue) {
		return And(ge(cap, 0), ge(new_spent, 0), ge(new_held, 0), ge(unresolved, 0), ge(recovery, 0), ge(external, 0), le(add(add(new_spent, new_held), offsets), cap));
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
		if (result === unsat) {
		} else if (result === sat) {
			print(`FAIL ${name}: sat`);
			print(await solver.model());
			return false;
		} else {
			throw new Error(`${name}: solver returned unknown`);
		}
		print(`PASS ${name}: all exact real values satisfying the assumptions`);
		return true;
	}
	const state = invariant(spent, held);
	admission_offset = add(recovery, external);
	if (env("BROKER_PROOF_MUTATION") !== "omit-unresolved") {
		admission_offset = add(admission_offset, unresolved);
	}
	const checks = [await prove("initial state with covered outside commitments", [ge(unresolved, 0), ge(recovery, 0), ge(external, 0), le(offsets, cap)], invariant(0, 0)), await prove("admit complete liability bound", [state, ge(quote, 0), le(add(add(add(spent, held), admission_offset), quote), cap)], invariant(spent, add(held, quote))), await prove("release unused liability", [state, ge(released, 0), le(released, held)], invariant(spent, sub(held, released))), await prove("settle actual usage within its hold", [state, ge(released, 0), le(released, held), ge(actual, 0), le(actual, released)], invariant(add(spent, actual), sub(held, released)))];
	const overrun = new Solver();
	overrun.add(state, gt(released, 0), le(released, held), gt(actual, released), gt(add(sub(add(add(spent, actual), held), released), offsets), cap));
	if ((await overrun.check()) !== sat) {
		throw new Error("expected an overrun counterexample");
	}
	print("SCOPE: provider overruns and changes to outside exposure are not covered");
	exit(checks.every(Boolean) ? 0 : 1);
}
