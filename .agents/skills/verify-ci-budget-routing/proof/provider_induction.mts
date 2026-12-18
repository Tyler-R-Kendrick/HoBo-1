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
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	let exposure;
	const [observed, held, cost, cap] = ["observed", "held", "cost", "cap"].map((name) => Real(name)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	exposure = add(observed, held);
	if (env("CI_PROVIDER_PROOF_MUTATION") === "ignore-observed") {
		exposure = held;
	}
	if (env("CI_PROVIDER_PROOF_MUTATION") === "ignore-held") {
		exposure = observed;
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
		print(`PASS ${name}: all exact real values satisfying the assumptions`);
		return true;
	}
	const valid = [ge(observed, 0), ge(held, 0)];
	const checks = [await prove("observed spending is included", valid, ge(exposure, observed)), await prove("held funds are included", valid, ge(exposure, held)), await prove("admission covers observed spending and held funds", [...valid, ge(cost, 0), ge(cap, 0), le(add(exposure, cost), cap)], And(le(add(observed, cost), cap), le(add(held, cost), cap)))];
	print("SCOPE: exact-real exposure with nonnegative truthful observations; not TypeScript refinement or external billing");
	exit(checks.every(Boolean) ? 0 : 1);
}
