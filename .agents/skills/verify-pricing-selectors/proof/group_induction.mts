import type { Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	add,
	env,
	exit,
	fail,
	ge,
	gt,
	mul,
	ne,
	Or,
	print,
	Real,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	let after_a;
	const [price_a, price_b, total_a, total_b, quantity] = ["price_a", "price_b", "total_a", "total_b", "quantity"].map((s) => Real(s)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const assumptions = [ge(price_a, 0), ge(price_b, 0), ge(total_a, 0), ge(total_b, 0), ge(quantity, 0)];
	const base = add(mul(price_a, total_a), mul(price_b, total_b));
	const mutated = env("PRICING_SELECTOR_PROOF_MUTATION") === "wrong-group";
	after_a = add(mul(mutated ? price_b : price_a, add(total_a, quantity)), mul(price_b, total_b));
	if (mutated) {
		after_a = add(base, mul(price_b, quantity));
	}
	const after_b = add(mul(price_a, total_a), mul(price_b, add(total_b, quantity)));
	const witness = new Solver();
	witness.add(...assumptions, ne(price_a, price_b), gt(quantity, 0));
	if ((await witness.check()) !== sat) {
		fail("grouping premises have no witness");
	}
	const proof = new Solver();
	proof.add(...assumptions, Or(ne(after_a, add(base, mul(price_a, quantity))), ne(after_b, add(base, mul(price_b, quantity)))));
	if ((await proof.check()) !== unsat) {
		print("FAIL: a workload is charged at the wrong group price:", await proof.model());
		exit(1);
	}
	print("PASS: each grouped increment contributes its own price for unbounded exact-real amounts");
}
