import type { Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	And,
	Bool,
	env,
	exit,
	fail,
	ge,
	gt,
	Implies,
	le,
	Not,
	Or,
	print,
	Real,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const [amount, budget, cap] = [Real("amount"), Real("budget"), Real("cap")] as [SmtTerm, SmtTerm, SmtTerm];
	const [budget_unlimited, cap_unlimited, is_quote, is_raw, valid_quote] = ["budget_unlimited", "cap_unlimited", "is_quote", "is_raw", "valid_quote"].map((s) => Bool(s)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const mutation = env("BROKER_QUOTE_PROOF_MUTATION");
	const base = [ge(amount, 0), ge(budget, 0), ge(cap, 0), Not(And(is_quote, is_raw))];
	const guard = And((mutation === "raw") ? true : Not(is_raw), (mutation === "quote") ? true : Implies(is_quote, valid_quote), (mutation === "cap") ? true : Or(cap_unlimited, le(amount, cap)), (mutation === "budget") ? true : Or(budget_unlimited, le(amount, budget)));
	const witness = new Solver();
	witness.add(...base, guard, gt(amount, 0), Not(is_quote), Not(is_raw));
	if ((await witness.check()) !== sat) {
		fail("authorization premises have no witness");
	}
	const proof = new Solver();
	proof.add(...base, guard, Or(is_raw, And(is_quote, Not(valid_quote)), And(Not(cap_unlimited), gt(amount, cap)), And(Not(budget_unlimited), gt(amount, budget))));
	if ((await proof.check()) !== unsat) {
		print("FAIL: unsafe evidence or spend can be authorized:", await proof.model());
		exit(1);
	}
	print("PASS: abstract authorization respects evidence and exact budget bounds");
}
