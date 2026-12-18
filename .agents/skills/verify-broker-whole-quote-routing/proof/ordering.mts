import type { Value as SmtValue, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	And,
	Array,
	at,
	Bool,
	env,
	eq,
	exit,
	ForAll,
	ge,
	gt,
	Implies,
	Int,
	IntSort,
	le,
	lt,
	Not,
	Or,
	print,
	Real,
	RealSort,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	let failed, result, solver, witness;
	const [n, chosen, k, j] = ["n", "chosen", "k", "j"].map((x) => Int(x)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const price = Array("price", IntSort(), RealSort());
	const bound = Array("bound", IntSort(), RealSort());
	const [available, cap] = [Real("available"), Real("cap")] as [SmtTerm, SmtTerm];
	const [evidence, limit, unique, safe_retry] = ["evidence", "limit", "unique", "safe_retry"].map((x) => Bool(x)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const mutation = (env("BROKER_WHOLE_QUOTE_PROOF_MUTATION") ?? "");
	const in_range = (x: SmtValue) => And(ge(x, 0), lt(x, n));
	const fits = (x: SmtValue) => And(le(at(bound, x), cap), le(at(bound, x), available));
	const valid = ForAll([k], Implies(in_range(k), And(ge(at(price, k), 0), ge(at(bound, k), at(price, k)))));
	const sorted_costs = ForAll([k, j], Implies(And(in_range(k), in_range(j), lt(k, j)), le(at(price, k), at(price, j))));
	const earlier_unaffordable = ForAll([k], Implies(And(in_range(k), lt(k, chosen)), Not(fits(k))));
	const premise = And(gt(n, 0), in_range(chosen), ge(cap, 0), ge(available, 0), valid, (mutation !== "ordering") ? sorted_costs : true, earlier_unaffordable, (mutation !== "budget") ? fits(chosen) : true, (mutation !== "evidence") ? evidence : true, (mutation !== "limit") ? limit : true, (mutation !== "identity") ? unique : true, (mutation !== "retry") ? Or(eq(chosen, 0), safe_retry) : true);
	const minimum = ForAll([k], Implies(And(in_range(k), fits(k)), le(at(price, chosen), at(price, k))));
	const obligations: [string, SmtValue][] = [["complete trusted search", evidence], ["bounded search", limit], ["unique resource identities", unique], ["selected liability fits budget", fits(chosen)], ["minimum quoted cost among affordable candidates", minimum], ["prior denial safe to retry", Implies(gt(chosen, 0), safe_retry)]];
	for (const [label, extra] of [["first candidate", eq(chosen, 0)], ["fallback", gt(chosen, 0)]] as const) {
		witness = new Solver();
		witness.add(premise, extra);
		if (!((await witness.check()) === sat)) throw new Error(`vacuous ${label} premise`);
	}
	failed = false;
	for (const [label, conclusion] of obligations) {
		solver = new Solver();
		solver.add(premise, Not(conclusion));
		result = await solver.check();
		if (result !== unsat) {
			print(`FAIL ${label}: ${result} ${(result === sat) ? await solver.model() : await solver.reasonUnknown()}`);
			failed = true;
		} else {
			print(`PASS ${label}: arbitrary finite count and exact-real amounts under stated premises`);
		}
	}
	print("SCOPE: sorted complete truthful quotes, fixed limits and honest no-reservation denials are assumptions; no TypeScript refinement or provider correctness is proven");
	exit(failed ? 1 : 0);
}
