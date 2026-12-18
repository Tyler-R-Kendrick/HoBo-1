import type { Term as SmtTerm, Value as SmtValue } from "../../../../scripts/checks/smt.mts";
import {
	And,
	Bool,
	Const,
	DeclareSort,
	env,
	eq,
	exit,
	If,
	Implies,
	Not,
	print,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	let failed, result, solver;
	const Inputs = DeclareSort("Inputs");
	const [baseline, source_at_copy, copied, digest, after_approval, before_start, worker_inputs, executed] = ["baseline", "source_at_copy", "copied", "digest", "after_approval", "before_start", "worker_inputs", "executed"].map((name) => Const(name, Inputs)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const [available, approved, prepared, invoked, worker_verified, started, persistent] = ["available", "approved", "prepared", "invoked", "worker_verified", "started", "persistent"].map((name) => Bool(name)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const mutation = (env("HOBO_LOCAL_WORK_MUTATION") ?? "");
	const work = If(persistent, worker_inputs, copied);
	const premise = And((mutation !== "snapshot") ? Implies(approved, available) : true, (mutation !== "materialize") ? Implies(approved, eq(source_at_copy, baseline)) : true, (mutation !== "bind") ? Implies(approved, eq(copied, source_at_copy)) : true, (mutation !== "digest") ? Implies(approved, eq(digest, baseline)) : true, Implies(prepared, approved), (mutation !== "approval") ? Implies(prepared, eq(after_approval, baseline)) : true, Implies(invoked, prepared), (mutation !== "handoff") ? Implies(invoked, eq(before_start, baseline)) : true, Implies(And(started, persistent), worker_verified), (mutation !== "worker") ? Implies(worker_verified, eq(worker_inputs, baseline)) : true, Implies(started, invoked), (mutation !== "execute") ? Implies(started, eq(executed, work)) : true);
	const obligations: [string, SmtValue][] = [["an available input snapshot was captured", Implies(started, available)], ["the copied source was the approved source", Implies(started, eq(source_at_copy, baseline))], ["the execution copy binds the copied bytes", Implies(started, eq(copied, source_at_copy))], ["the placement proof binds the approved input", Implies(started, eq(digest, baseline))], ["post-approval source observation is current", Implies(prepared, eq(after_approval, baseline))], ["handoff source observation is current", Implies(invoked, eq(before_start, baseline))], ["the worker verifies its execution copy", Implies(And(started, persistent), eq(worker_inputs, baseline))], ["executed work matches the approved input", Implies(started, eq(executed, baseline))]];
	const witness = new Solver();
	witness.add(premise, started, available, eq(source_at_copy, baseline), eq(copied, baseline), eq(digest, baseline), eq(after_approval, baseline), eq(before_start, baseline), eq(worker_inputs, baseline), eq(executed, baseline));
	if (!((await witness.check()) === sat)) throw new Error("assertion failed");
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
	print("SCOPE: equality abstracts SHA-256 and exact byte copying; excluded dependencies, dynamic external reads, same-user snapshot tampering and TypeScript refinement remain trusted");
	exit(failed ? 1 : 0);
}
