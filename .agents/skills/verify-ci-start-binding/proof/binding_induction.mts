import type { Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	And,
	Array,
	at,
	env,
	eq,
	exit,
	Implies,
	Ints,
	IntSort,
	ne,
	print,
	sat,
	Solver,
	Store,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const owner = Array("owner", IntSort(), IntSort());
	const [j, slot, x, y] = Ints("j slot x y") as [SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const none = -1;
	const unique_at_witnesses = Implies(And(ne(x, y), ne(at(owner, x), none)), ne(at(owner, x), at(owner, y)));
	const slot_unused_at_witnesses = And(ne(at(owner, x), slot), ne(at(owner, y), slot));
	const assumptions = [unique_at_witnesses, eq(at(owner, j), none), ne(slot, none)];
	if (env("START_BINDING_PROOF_MUTATION") !== "omit-slot-guard") {
		assumptions.push(slot_unused_at_witnesses);
	}
	const updated = Store(owner, j, slot);
	const violation = And(ne(x, y), ne(at(updated, x), none), eq(at(updated, x), at(updated, y)));
	const solver = new Solver();
	solver.add(...assumptions, violation);
	const result = await solver.check();
	if (ne(result, unsat)) {
		print(`FAIL: atomic binding can assign one slot to two jobs (${result})`);
		if (eq(result, sat)) {
			print(await solver.model());
		}
		exit(1);
	}
	print("PASS: an atomic binding preserves unique slot ownership for unbounded job and slot IDs");
}
