import type { Value as SmtValue, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	add,
	And,
	env,
	eq,
	exit,
	ge,
	gt,
	Ints,
	le,
	lt,
	Not,
	print,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const [base, seq, accepted] = Ints("base seq accepted") as [SmtTerm, SmtTerm, SmtTerm];
	function invariant(revision: SmtValue, successes: SmtValue) {
		return And(ge(base, 0), ge(successes, 0), le(successes, 1), ge(revision, add(base, successes)));
	}
	async function prove(name: string, assumptions: SmtValue[], conclusion: SmtValue) {
		const witness = new Solver();
		witness.add(...assumptions);
		if ((await witness.check()) !== sat) {
			throw new Error(`${name}: assumptions are unsatisfiable or unknown`);
		}
		const solver = new Solver();
		solver.add(...assumptions, Not(conclusion));
		const result = await solver.check();
		if (result !== unsat) {
			print(`FAIL ${name}: ${result}`);
			if (result === sat) {
				print(await solver.model());
			}
			return false;
		}
		print(`PASS ${name}: all integers satisfying the assumptions`);
		return true;
	}
	const state = invariant(seq, accepted);
	const admit = [state];
	if (env("CAPACITY_PROOF_MUTATION") !== "omit-revision-guard") {
		admit.push(eq(seq, base));
	}
	const checks = [await prove("initial snapshot", [ge(base, 0)], invariant(base, 0)), await prove("accepted shared-revision reservation", admit, invariant(add(seq, 1), add(accepted, 1))), await prove("another transaction advances revision", [state], invariant(add(seq, 1), accepted)), await prove("refused or idle contender", [state], invariant(seq, accepted))];
	const maximum = 4294967295;
	const bounded_advance = [ge(seq, 0), le(seq, maximum)];
	if (env("CAPACITY_PROOF_MUTATION") !== "omit-limit-guard") {
		bounded_advance.push(lt(seq, maximum));
	}
	checks.push(await prove("bounded revision advance", bounded_advance, And(gt(add(seq, 1), seq), le(add(seq, 1), maximum))));
	print("SCOPE: assumes atomic compare-and-increment and no resetting revisions");
	exit(checks.every(Boolean) ? 0 : 1);
}
