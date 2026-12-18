import type { Value as SmtValue, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	And,
	Bool,
	env,
	eq,
	exit,
	ge,
	gt,
	Implies,
	le,
	lt,
	Not,
	Or,
	print,
	Real,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	let ok, solver, witness;
	const [observed, now, expiry, old, new_] = ["observed", "now", "expiry", "old", "new"].map((x) => Real(x)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const [valid, changed, evidence, spend] = ["valid", "changed", "evidence", "spend"].map((x) => Bool(x)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const mutation = (env("HOSTING_TIME_PROOF_MUTATION") ?? "");
	const fresh = And(valid, (mutation !== "future") ? le(observed, now) : true, lt(now, expiry));
	const history = And(ge(new_, old), Or(gt(new_, old), Not(changed), (mutation !== "equality") ? And(spend, evidence) : true));
	const claims: [string, SmtValue, SmtValue][] = [["accepted evidence is valid, not future or expired", fresh, And(valid, le(observed, now), lt(now, expiry))], ["accepted history does not go backwards", history, ge(new_, old)], ["same-time changes need spend reconciliation", history, Implies(And(changed, eq(new_, old)), And(spend, evidence))]];
	ok = true;
	for (const [label, premise, claim] of claims) {
		witness = new Solver();
		witness.add(premise);
		if ((await witness.check()) !== sat) {
			throw new Error(`${label}: no premise witness`);
		}
		solver = new Solver();
		solver.add(premise, Not(claim));
		if ((await solver.check()) !== unsat) {
			print(`FAIL ${label}: ${await solver.model()}`);
			ok = false;
		} else {
			print(`PASS ${label}: all exact-real values satisfying the premises`);
		}
	}
	print("SCOPE: calendar parsing, offset conversion, storage, provider evidence and TypeScript refinement are not proven");
	if (!ok) {
		exit(1);
	}
}
