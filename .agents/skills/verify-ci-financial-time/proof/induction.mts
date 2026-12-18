import type { Value as SmtValue, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	add,
	And,
	Bool,
	div,
	env,
	exit,
	ge,
	gt,
	If,
	Int,
	le,
	lt,
	mul,
	ne,
	Not,
	Or,
	print,
	Real,
	sat,
	Solver,
	sub,
	ToInt,
	ToReal,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	let failed, solver, witness;
	const [observed, previous, now, start, finish, expiry] = ["observed", "previous", "now", "start", "finish", "expiry"].map((name) => Real(name)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const [changed, valid] = [Bool("changed"), Bool("valid")] as [SmtTerm, SmtTerm];
	const duration = Int("duration_ms");
	const mutation = (env("CI_TIME_PROOF_MUTATION") ?? "");
	const allowed = And(valid, (mutation !== "future") ? le(observed, now) : true, (mutation !== "backward") ? ge(observed, previous) : true, (mutation !== "same") ? Or(ne(observed, previous), Not(changed)) : true);
	const covered = (mutation !== "coverage") ? ge(expiry, add(start, ToReal(duration))) : ge(expiry, add(ToReal(ToInt(start)), ToReal(duration)));
	const [start_ms, finish_ms] = [ToInt(start), ToInt(finish)];
	const approx = div(add(sub(finish_ms, start_ms), 59999), 60000);
	const billed = (mutation !== "duration") ? If(gt(finish, add(start, ToReal(mul(approx, 60000)))), add(approx, 1), approx) : approx;
	const base = And(ge(start, 0), ge(finish, start), ge(duration, 0));
	const obligations: [string, SmtValue, SmtValue][] = [["accepted evidence has a valid timestamp", allowed, valid], ["accepted evidence is not future", allowed, le(observed, now)], ["accepted evidence does not move backwards", allowed, ge(observed, previous)], ["changed evidence needs a newer instant", And(allowed, changed), gt(observed, previous)], ["accepted evidence covers the full duration", And(ge(start, 0), ge(duration, 0), covered), ge(expiry, add(start, ToReal(duration)))], ["whole-minute billing covers the complete duration", base, ge(ToReal(mul(billed, 60000)), sub(finish, start))], ["whole-minute billing is minimal", And(base, gt(billed, 0)), lt(ToReal(mul(sub(billed, 1), 60000)), sub(finish, start))]];
	failed = false;
	for (const [label, premise, conclusion] of obligations) {
		witness = new Solver();
		witness.add(premise);
		if (!((await witness.check()) === sat)) throw new Error(`vacuous premise: ${label}`);
		solver = new Solver();
		solver.add(premise, Not(conclusion));
		if ((await solver.check()) !== unsat) {
			print(`FAIL ${label}: ${await solver.model()}`);
			failed = true;
		} else {
			print(`PASS ${label}: all modeled exact-real inputs satisfying the premises`);
		}
	}
	print("SCOPE: timestamp parsing and addition implementation, source authenticity, clock accuracy, external effects and TypeScript refinement are not proven");
	exit(failed ? 1 : 0);
}
