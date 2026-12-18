import type { Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	add,
	env,
	eq,
	exit,
	fail,
	ge,
	gt,
	If,
	lt,
	ne,
	print,
	Real,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const [end, start, point] = [Real("first_end"), Real("second_start"), Real("point")] as [SmtTerm, SmtTerm, SmtTerm];
	const mutation = env("PRICING_TIER_PROOF_MUTATION") === "omit-adjacency";
	const assumptions = [gt(end, 0), gt(start, 0), ge(point, 0)];
	if (!mutation) {
		assumptions.push(eq(end, start));
	}
	const covered = add(If(lt(point, end), 1, 0), If(ge(point, start), 1, 0));
	const witness = new Solver();
	witness.add(...assumptions, gt(point, 0));
	if ((await witness.check()) !== sat) {
		fail("tier premises have no witness");
	}
	const proof = new Solver();
	proof.add(...assumptions, ne(covered, 1));
	if ((await proof.check()) !== unsat) {
		print("FAIL: a point has a gap or overlapping coverage:", await proof.model());
		exit(1);
	}
	print("PASS: adjacent abstract tiers cover each nonnegative point exactly once");
}
