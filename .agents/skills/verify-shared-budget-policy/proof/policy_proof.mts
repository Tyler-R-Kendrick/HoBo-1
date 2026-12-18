import type { Value as SmtValue, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	add,
	And,
	Bool,
	env,
	exit,
	ge,
	gt,
	Ints,
	le,
	lt,
	Not,
	Or,
	print,
	sat,
	Solver,
	sub,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const [cap, exposure, cost, start, now, duration, end] = Ints("cap exposure cost start now duration end") as [SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const [strict, native, planning] = [Bool("strict"), Bool("native"), Bool("planning")] as [SmtTerm, SmtTerm, SmtTerm];
	const [scope_ok, window_ok, metrics_ok] = [Bool("scope_ok"), Bool("window_ok"), Bool("metrics_ok")] as [SmtTerm, SmtTerm, SmtTerm];
	const mutation = env("SHARED_POLICY_PROOF_MUTATION");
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
	const amount_guard = le(add(exposure, (mutation === "omit-cost") ? 0 : cost), cap);
	const native_guard = (mutation !== "omit-native") ? Or(Not(strict), native, planning) : true;
	const feasible = And(scope_ok, window_ok, metrics_ok, amount_guard, native_guard);
	const checks = [await prove("admission covers exposure and bound", [ge(cap, 0), ge(exposure, 0), ge(cost, 0), amount_guard], And(le(add(exposure, cost), cap), ge(sub(sub(cap, exposure), cost), 0))), await prove("strict admission needs native provenance", [feasible, strict, Not(planning)], native), await prove("funded window covers work", [ge(start, 0), ge(now, start), ge(duration, 0), gt(end, start), lt(now, end), le(add(now, duration), end)], And(ge(sub(end, now), 0), le(duration, sub(end, now))))];
	print("SCOPE: trusted inputs, exact integers, and atomic evaluation; not implementation refinement or provider authentication");
	exit(checks.every(Boolean) ? 0 : 1);
}
