import type { Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	And,
	Bool,
	env,
	exit,
	fail,
	ge,
	gt,
	Int,
	le,
	mul,
	Not,
	Or,
	print,
	Real,
	sat,
	Solver,
	ToReal,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const count = Int("count");
	const balance = Real("balance");
	const [owned, present, account_scoped] = [Bool("owned"), Bool("present"), Bool("account_scoped")] as [SmtTerm, SmtTerm, SmtTerm];
	const mutation = env("PRICING_IDENTITY_PROOF_MUTATION");
	const guard = And(owned, present, (mutation !== "omit-account") ? account_scoped : true, (mutation !== "omit-unique") ? le(count, 1) : true);
	const base = [ge(count, 1), gt(balance, 0), guard];
	const probe = new Solver();
	probe.add(...base);
	if ((await probe.check()) !== sat) {
		fail("source admission premises have no witness");
	}
	const proof = new Solver();
	proof.add(...base, Or(Not(owned), Not(present), Not(account_scoped), gt(mul(ToReal(count), balance), balance)));
	if ((await proof.check()) !== unsat) {
		print("FAIL: accepted source can be foreign, absent, unscoped, or counted twice:", await proof.model());
		exit(1);
	}
	print("PASS: a unique owned, account-scoped source cannot be counted twice in the abstraction");
}
