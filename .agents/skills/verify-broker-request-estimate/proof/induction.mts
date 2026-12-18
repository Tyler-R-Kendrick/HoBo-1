import type { Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	And,
	Bool,
	env,
	eq,
	exit,
	ge,
	If,
	Implies,
	Not,
	Or,
	print,
	Real,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	let ok, solver;
	const [a_present, b_present] = [Bool("camel_present"), Bool("snake_present")] as [SmtTerm, SmtTerm];
	const [a, b] = [Real("camel_value"), Real("snake_value")] as [SmtTerm, SmtTerm];
	const mutation = (env("ESTIMATE_PROOF_MUTATION") ?? "");
	const presence = (mutation !== "missing") ? Or(a_present, b_present) : true;
	const agreement = (mutation !== "conflict") ? Implies(And(a_present, b_present), eq(a, b)) : true;
	const accepted = And(presence, agreement, Implies(a_present, ge(a, 0)), Implies(b_present, ge(b, 0)));
	const selected = If(a_present, a, b);
	const claims = { "explicit estimate": Or(a_present, b_present), "unambiguous aliases": Implies(And(a_present, b_present), eq(a, b)), "nonnegative selected estimate": ge(selected, 0) };
	const witness = new Solver();
	witness.add(accepted);
	if (!((await witness.check()) === sat)) throw new Error("assertion failed");
	ok = true;
	for (const [label, claim] of Object.entries(claims)) {
		solver = new Solver();
		solver.add(accepted, Not(claim));
		if ((await solver.check()) !== unsat) {
			print(`FAIL ${label}: ${await solver.model()}`);
			ok = false;
		} else {
			print(`PASS ${label}: all accepted exact-real values`);
		}
	}
	print("SCOPE: JSON/protobuf parsing, finite numeric representations, caller honesty and code refinement are not proven");
	if (!ok) {
		exit(1);
	}
}
