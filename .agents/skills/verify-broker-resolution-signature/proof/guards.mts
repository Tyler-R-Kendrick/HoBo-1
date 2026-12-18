import type { Value as SmtValue, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	And,
	Bool,
	env,
	exit,
	Implies,
	Not,
	Or,
	print,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	let failed, solver;
	const [sign, enrolled, same, valid, digest, signing_match, public_only] = ["sign", "enrolled", "same", "valid", "digest", "signing_match", "public_only"].map((n) => Bool(n)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const mutation = (env("BROKER_SIGNATURE_PROOF_MUTATION") ?? "");
	const verify = And((mutation !== "trust") ? enrolled : true, (mutation !== "key") ? same : true, (mutation !== "signature") ? valid : true, (mutation !== "digest") ? digest : true, (mutation !== "public") ? public_only : true);
	const signing = And((mutation !== "signing") ? signing_match : true, (mutation !== "public") ? public_only : true);
	const premise = Or(And(sign, signing), And(Not(sign), verify));
	const obligations: [string, SmtValue][] = [["verification uses enrolled matching key", Implies(Not(sign), And(enrolled, same))], ["verification checks signature", Implies(Not(sign), valid)], ["verification checks digest", Implies(Not(sign), digest)], ["signing keys match", Implies(sign, signing_match)], ["advertised keys contain public material only", public_only]];
	failed = false;
	const w = new Solver();
	w.add(premise);
	if (!((await w.check()) === sat)) throw new Error("vacuous acceptance premise");
	for (const [label, conclusion] of obligations) {
		solver = new Solver();
		solver.add(premise, Not(conclusion));
		if ((await solver.check()) !== unsat) {
			print(`FAIL ${label}: ${await solver.model()}`);
			failed = true;
		} else {
			print(`PASS ${label}: all modeled inputs satisfying the guards`);
		}
	}
	print("SCOPE: assumes cryptographic primitives, key enrollment and Boolean abstractions; no cryptographic or TypeScript refinement proof");
	exit(failed ? 1 : 0);
}
