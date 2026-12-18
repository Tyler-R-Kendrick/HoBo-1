import type { Value as SmtValue, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	And,
	Bool,
	Const,
	DeclareSort,
	env,
	eq,
	exit,
	Function,
	Implies,
	Int,
	IntSort,
	Not,
	print,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	let failed, result, solver;
	const Quote = DeclareSort("Quote");
	const hash_of = Function("hash_of", Quote, IntSort());
	const [selected, approved] = [Const("selected", Quote), Const("approved", Quote)] as [SmtTerm, SmtTerm];
	const digest = Int("proof_digest");
	const [issued, has_digest, id_matches] = ["issued", "has_digest", "id_matches"].map((name) => Bool(name)) as [SmtTerm, SmtTerm, SmtTerm];
	const mutation = (env("YARD_POLICY_PROOF_MUTATION") ?? "");
	const proof_binding = Implies(has_digest, eq(digest, hash_of(approved)));
	const collision_resistance = Implies(eq(hash_of(selected), hash_of(approved)), eq(selected, approved));
	const requirements = [];
	if (mutation !== "presence") {
		requirements.push(has_digest);
	}
	if (mutation !== "identifier") {
		requirements.push(id_matches);
	}
	if (mutation !== "digest") {
		requirements.push(eq(digest, hash_of(selected)));
	}
	const premise = And(Implies(issued, And(...requirements)), (mutation !== "proof_binding") ? proof_binding : true, (mutation !== "collision") ? collision_resistance : true);
	const obligations: [string, SmtValue][] = [["present digest", Implies(issued, has_digest)], ["matching ID", Implies(issued, id_matches)], ["approved content", Implies(issued, eq(selected, approved))]];
	const witness = new Solver();
	witness.add(premise, issued, has_digest, id_matches, eq(selected, approved));
	if (!((await witness.check()) === sat)) throw new Error("no successful authorization witness");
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
	print("SCOPE: assumes honest proof binding, collision resistance for this pair and correct serialization; does not prove TypeScript refinement or provider costs");
	exit(failed ? 1 : 0);
}
