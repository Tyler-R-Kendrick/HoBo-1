import type { Value as SmtValue, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	And,
	Bool,
	env,
	eq,
	exit,
	If,
	Int,
	ne,
	Not,
	print,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	let failed, result, solver;
	const [r1, r2, d1, d2, initial, changed] = ["r1", "r2", "d1", "d2", "initial", "changed"].map((x) => Int(x)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const mutated = Bool("mutated");
	const mutation = (env("YARD_BINDING_PROOF_MUTATION") ?? "");
	const unique = (mutation !== "identity") ? ne(r1, r2) : true;
	const lookup = (key: SmtValue) => If(eq(key, r1), (mutation === "association") ? d2 : d1, If(eq(key, r2), d2, 0));
	const bound = (mutation !== "snapshot") ? initial : If(mutated, changed, initial);
	const premise = And(unique, ne(initial, changed));
	const obligations: [string, SmtValue][] = [["first resource association", eq(lookup(r1), d1)], ["second resource association", eq(lookup(r2), d2)], ["accepted resource snapshot", eq(bound, initial)]];
	const witness = new Solver();
	witness.add(premise, mutated);
	if (!((await witness.check()) === sat)) throw new Error("vacuous mutated-input premise");
	failed = false;
	for (const [label, conclusion] of obligations) {
		solver = new Solver();
		solver.add(premise, Not(conclusion));
		result = await solver.check();
		if (result !== unsat) {
			print(`FAIL ${label}: ${result} ${(result === sat) ? await solver.model() : await solver.reasonUnknown()}`);
			failed = true;
		} else {
			print(`PASS ${label}: arbitrary identities under stated premises`);
		}
	}
	print("SCOPE: models two IDs and a private snapshot, assumes exact identity and does not prove TypeScript refinement, transport or execution");
	exit(failed ? 1 : 0);
}
