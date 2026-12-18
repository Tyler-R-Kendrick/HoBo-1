import type { Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	add,
	And,
	Array,
	env,
	exit,
	ForAll,
	gt,
	If,
	Implies,
	Int,
	IntSort,
	le,
	lt,
	Not,
	print,
	Select,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const ranks = Array("job_ranks", IntSort(), IntSort());
	const [i, k, best] = [Int("position"), Int("k"), Int("best_rank")] as [SmtTerm, SmtTerm, SmtTerm];
	const rank = Select(ranks, i);
	const prefix = ForAll([k], Implies(And(le(0, k), lt(k, i)), And(le(0, Select(ranks, k)), le(Select(ranks, k), best))));
	const next_best = (env("CI_CORRELATION_PROOF_MUTATION") === "ignore-next") ? best : If(gt(rank, best), rank, best);
	const conclusion = ForAll([k], Implies(And(le(0, k), lt(k, add(i, 1))), le(Select(ranks, k), next_best)));
	const solver = new Solver();
	solver.add(le(0, i), le(0, best), le(best, 2), le(0, rank), le(rank, 2), prefix, Not(conclusion));
	const result = await solver.check();
	if (result !== unsat) {
		print(`FAIL matching-job priority induction: ${result}`);
		if ((`${result}`) === "sat") {
			print(await solver.model());
		}
		exit(1);
	}
	print("PASS matching-job priority induction");
}
