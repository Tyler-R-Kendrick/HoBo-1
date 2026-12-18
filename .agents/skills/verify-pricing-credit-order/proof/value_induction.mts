import type { Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	add,
	And,
	Bool,
	env,
	eq,
	exit,
	fail,
	ge,
	gt,
	If,
	le,
	lt,
	ne,
	Not,
	Or,
	print,
	Real,
	sat,
	Solver,
	sub,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const [balance, capacity, charge] = [Real("balance"), Real("capacity"), Real("charge")] as [SmtTerm, SmtTerm, SmtTerm];
	const [basis, requested] = [Real("basis"), Real("requested")] as [SmtTerm, SmtTerm];
	const derived = Bool("derived");
	const debit = If(lt(balance, charge), balance, charge);
	const allocated = If(eq(debit, 0), 0, requested);
	const mutation = env("PRICING_VALUES_PROOF_MUTATION");
	const assumptions = [ge(capacity, 0), ge(balance, 0), ge(charge, 0), ge(basis, 0), ge(requested, 0), (mutation === "omit-capacity") ? true : le(balance, capacity), (mutation === "omit-basis") ? true : le(allocated, basis), (mutation === "omit-derived") ? true : Or(Not(derived), eq(requested, 0))];
	const witness = new Solver();
	witness.add(...assumptions, gt(balance, 0), gt(charge, 0));
	if ((await witness.check()) !== sat) {
		fail("source debit premises have no positive witness");
	}
	const proof = new Solver();
	proof.add(...assumptions, Or(lt(debit, 0), gt(debit, balance), gt(debit, charge), gt(balance, capacity), lt(sub(balance, debit), 0), lt(sub(basis, allocated), 0), ne(add(sub(basis, allocated), allocated), basis), And(derived, ne(allocated, 0))));
	if ((await proof.check()) !== unsat) {
		print("FAIL: abstract source debit violates safety:", await proof.model());
		exit(1);
	}
	print("PASS: an abstract source debit preserves capacity, nonnegative balances and basis");
}
