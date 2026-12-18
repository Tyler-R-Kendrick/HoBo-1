import type { Value as SmtValue, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	add,
	And,
	env,
	exit,
	ge,
	le,
	Not,
	print,
	Real,
	sat,
	Solver,
	sub,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const [spent, held, cap, request, retired, actual] = ["spent", "held", "cap", "request", "retired", "actual"].map((x) => Real(x)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const mutation = (env("METERED_PROOF_MUTATION") ?? "");
	const assumptions = [ge(spent, 0), ge(held, 0), ge(cap, 0), le(add(spent, held), cap)];
	async function check(name: string, premises: SmtValue[], conclusion: SmtValue) {
		const witness = new Solver();
		witness.add(...premises);
		if ((await witness.check()) !== sat) {
			throw new Error(`${name}: premises have no witness`);
		}
		const solver = new Solver();
		solver.add(...premises, Not(conclusion));
		if ((await solver.check()) !== unsat) {
			print(`FAIL ${name}: ${await solver.model()}`);
			return false;
		}
		print(`PASS ${name}: all exact-real values satisfying the assumptions`);
		return true;
	}
	const admission_guard = (mutation === "omit-held") ? le(add(spent, request), cap) : le(add(add(spent, held), request), cap);
	const usage_guard = (mutation === "ignore-overrun") ? ge(actual, 0) : And(ge(actual, 0), le(actual, retired));
	const results = [await check("admit a fresh hold", add(assumptions, [ge(request, 0), admission_guard]), le(add(add(spent, held), request), cap)), await check("release confirmed unused funds", add(assumptions, [ge(retired, 0), le(retired, held)]), le(sub(add(spent, held), retired), cap)), await check("replace a hold with final usage", add(assumptions, [ge(retired, 0), le(retired, held), usage_guard]), le(sub(add(add(spent, actual), held), retired), cap))];
	print("SCOPE: outside charges, provider overruns, forged facts, persistence and TypeScript refinement are not proven");
	if (!results.every(Boolean)) {
		exit(1);
	}
}
