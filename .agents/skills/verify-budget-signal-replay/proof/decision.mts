import type { Value as SmtValue, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	And,
	at,
	Bool,
	env,
	exit,
	Not,
	Or,
	print,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	let checks: SmtValue[];
	let failed, mutation, solver, witness;
	const [complete, history_reconstructed, same_key, signal_type, same_scope, same_payload, metadata_ok] = ["complete", "history_reconstructed", "same_key", "signal_type", "same_scope", "same_payload", "metadata_ok"].map((name) => Bool(name)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	mutation = (env("BUDGET_SIGNAL_PROOF_MUTATION") ?? "");
	checks = [signal_type, same_scope, same_payload, metadata_ok];
	if (["type", "scope", "payload", "metadata"].includes(mutation)) {
		checks[at({ type: 0, scope: 1, payload: 2, metadata: 3 }, mutation)] = true;
	}
	const conflict = And(same_key, Not(And(...checks)));
	const refused = Or((mutation !== "incomplete") ? Not(complete) : false, (mutation !== "orphan") ? Not(history_reconstructed) : false, conflict);
	const suppressed = And(Not(refused), same_key);
	const emitted = And(Not(refused), Not(same_key));
	const obligations: [string, SmtValue, SmtValue][] = [["suppression requires complete and identical evidence", suppressed, And(complete, history_reconstructed, same_key, signal_type, same_scope, same_payload, metadata_ok)], ["incomplete financial facts cannot return signals", Not(complete), And(Not(suppressed), Not(emitted))], ["orphaned history cannot return signals", Not(history_reconstructed), And(Not(suppressed), Not(emitted))], ["conflicting keys require reconciliation", And(same_key, Not(And(signal_type, same_scope, same_payload, metadata_ok))), refused], ["unoccupied keys emit when facts are complete", And(complete, history_reconstructed, Not(same_key)), emitted], ["identical records suppress on complete replay", And(complete, history_reconstructed, same_key, signal_type, same_scope, same_payload, metadata_ok), suppressed]];
	failed = false;
	for (const [label, premise, conclusion] of obligations) {
		witness = new Solver();
		witness.add(premise);
		if (!((await witness.check()) === sat)) throw new Error(`vacuous premise: ${label}`);
		solver = new Solver();
		solver.add(premise, Not(conclusion));
		if ((await solver.check()) !== unsat) {
			print(`FAIL ${label}: ${await solver.model()}`);
			failed = true;
		} else {
			print(`PASS ${label}: all abstract boolean inputs satisfying the premise`);
		}
	}
	print("SCOPE: this proves the abstract decision, not its TypeScript refinement, key construction, event authenticity, arithmetic or concurrent append");
	exit(failed ? 1 : 0);
}
