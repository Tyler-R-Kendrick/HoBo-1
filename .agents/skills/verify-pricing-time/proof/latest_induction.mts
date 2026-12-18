import type { Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	env,
	eq,
	exit,
	fail,
	ge,
	If,
	Int,
	ne,
	Or,
	print,
	Real,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const [ta, tb] = [Int("time_a"), Int("time_b")] as [SmtTerm, SmtTerm];
	const [a, b] = [Real("value_a"), Real("value_b")] as [SmtTerm, SmtTerm];
	const mutated = env("PRICING_LATEST_PROOF_MUTATION") === "allow-conflict";
	const assumptions = mutated ? [] : [Or(ne(ta, tb), eq(a, b))];
	const first_ab = If(ge(ta, tb), a, b);
	const first_ba = If(ge(tb, ta), b, a);
	const witness = new Solver();
	witness.add(...assumptions, eq(ta, tb), eq(a, b));
	if ((await witness.check()) !== sat) {
		fail("latest-selection premises have no witness");
	}
	const proof = new Solver();
	proof.add(...assumptions, ne(first_ab, first_ba));
	if ((await proof.check()) !== unsat) {
		print("FAIL: latest value changes with input order:", await proof.model());
		exit(1);
	}
	print("PASS: an unambiguous latest value is independent of input order");
}
