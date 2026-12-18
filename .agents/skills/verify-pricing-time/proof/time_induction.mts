import type { Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	And,
	env,
	exit,
	fail,
	ge,
	gt,
	Ints,
	le,
	lt,
	Or,
	print,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const [start, end, at_, horizon, inner_start, inner_end] = Ints("start end at horizon inner_start inner_end") as [SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const mutated = env("PRICING_TIME_PROOF_MUTATION") === "omit-end";
	const guard = mutated ? le(start, at_) : And(le(start, at_), ge(end, horizon));
	const base = [guard, le(at_, inner_start), le(inner_start, inner_end), le(inner_end, horizon)];
	const probe = new Solver();
	probe.add(...base);
	if ((await probe.check()) !== sat) {
		fail("coverage premises have no witness");
	}
	const proof = new Solver();
	proof.add(...base, Or(gt(start, inner_start), lt(end, inner_end)));
	if ((await proof.check()) !== unsat) {
		print("FAIL: an accepted interval may not cover a subinterval:", await proof.model());
		exit(1);
	}
	print("PASS: an exact covering interval covers every contained subinterval");
}
