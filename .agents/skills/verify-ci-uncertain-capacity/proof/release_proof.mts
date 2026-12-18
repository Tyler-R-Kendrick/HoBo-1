import type { Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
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
	Not,
	Or,
	print,
	sat,
	Solver,
	sub,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const [approved, reserved, available, cost] = Ints("approved reserved available cost") as [SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const [confirmed, claimed, settled, already_released] = ["confirmed", "claimed", "settled", "already_released"].map((x) => Bool(x)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const assumptions = And(ge(approved, 0), gt(cost, 0), ge(reserved, cost), ge(available, 0), eq(approved, add(reserved, available)));
	const conditions = [Not(already_released), Or(Not(claimed), settled)];
	if (env("UNCERTAIN_PROOF_MUTATION") !== "omit-confirmation") {
		conditions.push(confirmed);
	}
	const release = And(...conditions);
	const new_reserved = If(release, sub(reserved, cost), reserved);
	const new_available = If(release, add(available, cost), available);
	const new_released = Or(already_released, release);
	const second_release = And(Not(new_released), confirmed, Or(Not(claimed), settled));
	const obligation = And(ge(new_reserved, 0), eq(add(new_reserved, new_available), approved), Implies(release, confirmed), Implies(And(release, claimed), settled), Implies(release, Not(second_release)));
	const solver = new Solver();
	solver.add(assumptions, Not(obligation));
	const result = await solver.check();
	if (result !== unsat) {
		print(`FAIL: uncertain release obligation (${result})`);
		if (result === sat) {
			print(await solver.model());
		}
		exit(1);
	}
	print("PASS: atomic confirmed release preserves unbounded accounting and cannot release twice");
}
