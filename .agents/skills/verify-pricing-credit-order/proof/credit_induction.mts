import type { Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	add,
	env,
	exit,
	fail,
	ge,
	gt,
	If,
	Ints,
	lt,
	ne,
	Or,
	print,
	Reals,
	sat,
	Solver,
	sub,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const [paid_id, promo_id] = Ints("paid_id promo_id") as [SmtTerm, SmtTerm];
	const [paid, promo, demand, paid_basis] = Reals("paid promo demand paid_basis") as [SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const base = [ne(paid_id, promo_id), gt(demand, 0), ge(paid, demand), ge(promo, demand), ge(paid_basis, 0)];
	const probe = new Solver();
	probe.add(...base);
	if ((await probe.check()) !== sat) {
		fail("credit proof premises have no witness");
	}
	const use_paid = lt(paid_id, promo_id);
	const mutated = env("PRICING_CREDIT_PROOF_MUTATION") === "omit-debit";
	const paid_after = mutated ? paid : If(use_paid, sub(paid, demand), paid);
	const promo_after = If(use_paid, promo, sub(promo, demand));
	const effective = If(use_paid, paid_basis, 0);
	const proof = new Solver();
	proof.add(...base, Or(lt(paid_after, 0), lt(promo_after, 0), ne(add(add(paid_after, promo_after), demand), add(paid, promo)), lt(effective, 0)));
	if ((await proof.check()) !== unsat) {
		print("FAIL: credit balance is not conserved:", await proof.model());
		exit(1);
	}
	print("PASS: one abstract ordered credit use preserves balance and nonnegative basis");
}
