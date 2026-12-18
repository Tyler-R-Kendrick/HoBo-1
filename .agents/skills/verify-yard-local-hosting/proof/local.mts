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
	const names = ["authority", "binding", "policy", "obligations", "evidence", "zero", "identities", "authorities", "context", "final_context"];
	const flags = Object.fromEntries(names.map((name) => [name, Bool(name)]));
	const [started, durable] = [Bool("started"), Bool("durable")] as [SmtTerm, SmtTerm];
	const mutation = (env("YARD_LOCAL_PROOF_MUTATION") ?? "");
	const premise = And(...Object.entries(flags).map(([name, value]) => (mutation !== name) ? value : true), (mutation !== "generation") ? Implies(started, durable) : true);
	const obligations: [string, SmtValue][] = add(Object.entries(flags), [["funded generation", Implies(started, durable)]]);
	const witness = new Solver();
	witness.add(premise, started);
	if (!((await witness.check()) === sat)) throw new Error("vacuous local and funded-generation premise");
	failed = false;
	for (const [label, conclusion] of obligations) {
		solver = new Solver();
		solver.add(premise, Not(conclusion));
		result = await solver.check();
		if (result !== unsat) {
			print(`FAIL ${label}: ${result} ${(result === sat) ? await solver.model() : await solver.reasonUnknown()}`);
			failed = true;
		} else {
			print(`PASS ${label}: stated Boolean guards imply the property`);
		}
	}
	print("SCOPE: host policy, proof binding, zero managed liability, catalog hashes and durable funding are trusted predicates; no implementation refinement or external costs are proven");
	exit(failed ? 1 : 0);
}
