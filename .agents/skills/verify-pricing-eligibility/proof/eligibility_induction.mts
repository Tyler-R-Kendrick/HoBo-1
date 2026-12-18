import type { Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	And,
	Bool,
	env,
	exit,
	fail,
	Not,
	Or,
	print,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const [complete, partial, allow, present] = ["complete", "partial", "allow", "present"].map((s) => Bool(s)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const mutation = env("PRICING_ELIGIBILITY_PROOF_MUTATION");
	const valid = Or(complete, partial);
	const quoted = And(valid, Or(complete, allow));
	const eligible = (mutation === "partial-eligible") ? true : complete;
	const selected = And(quoted, eligible, (mutation === "ignore-missing") ? true : present);
	const witness = new Solver();
	witness.add(complete, Not(partial), present, selected);
	if ((await witness.check()) !== sat) {
		fail("eligibility premises have no witness");
	}
	const proof = new Solver();
	proof.add(Not(And(complete, partial)), selected, Or(Not(complete), Not(present)));
	if ((await proof.check()) !== unsat) {
		print("FAIL: incomplete state or missing metadata can be selected:", await proof.model());
		exit(1);
	}
	print("PASS: selection requires complete state and present eligibility");
}
