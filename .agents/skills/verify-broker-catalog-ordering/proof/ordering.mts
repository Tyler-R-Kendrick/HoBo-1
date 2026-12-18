import type { Value as SmtValue, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	And,
	Bool,
	env,
	eq,
	exit,
	ge,
	If,
	Implies,
	le,
	lt,
	Not,
	print,
	Real,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	let failed, s;
	const [price_a, price_b] = ["price_a", "price_b"].map((n) => Real(n)) as [SmtTerm, SmtTerm];
	const [valid_a, valid_b, same_unit, distinct, a_before] = ["valid_a", "valid_b", "same_unit", "distinct", "a_before"].map((n) => Bool(n)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const mutation = (env("BROKER_RANKING_PROOF_MUTATION") ?? "");
	const allowed = And(ge(price_a, 0), ge(price_b, 0), (mutation !== "price") ? And(valid_a, valid_b) : true, (mutation !== "unit") ? same_unit : true, (mutation !== "identity") ? distinct : true);
	const a_score = (mutation !== "exact") ? price_a : 0;
	const b_score = (mutation !== "exact") ? price_b : 0;
	const tie = (mutation !== "tie") ? a_before : Not(a_before);
	const choose_a = If(lt(a_score, b_score), true, If(lt(b_score, a_score), false, tie));
	const obligations: [string, SmtValue][] = [["valid prices", And(valid_a, valid_b)], ["comparable units", same_unit], ["unique identities", distinct], ["minimum exact price", If(choose_a, le(price_a, price_b), le(price_b, price_a))], ["stable identity tie", Implies(eq(price_a, price_b), eq(choose_a, a_before))]];
	const w = new Solver();
	w.add(allowed);
	if (!((await w.check()) === sat)) throw new Error("vacuous ordering premise");
	failed = false;
	for (const [label, conclusion] of obligations) {
		s = new Solver();
		s.add(allowed, Not(conclusion));
		if ((await s.check()) !== unsat) {
			print(`FAIL ${label}: ${await s.model()}`);
			failed = true;
		} else {
			print(`PASS ${label}: all modeled exact-real inputs satisfying the guards`);
		}
	}
	print("SCOPE: assumes exact price parsing and comparable units; currency, complete quotes, real billing and TypeScript refinement are not proven");
	exit(failed ? 1 : 0);
}
