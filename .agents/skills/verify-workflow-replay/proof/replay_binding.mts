import type { Term as SmtTerm, Value as SmtValue, CheckResult as SmtCheckResult } from "../../../../scripts/checks/smt.mts";
import {
	add,
	at,
	Bool,
	eq,
	Implies,
	ne,
	Not,
	print,
	sat,
	Solver,
	String,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const [captured, recorded, used] = [String("captured"), String("recorded"), String("used")] as [SmtTerm, SmtTerm, SmtTerm];
	const [name, recorded_name] = [String("name"), String("recorded_name")] as [SmtTerm, SmtTerm];
	const [seed, recorded_seed] = [String("seed"), String("recorded_seed")] as [SmtTerm, SmtTerm];
	const [code, captured_code] = [String("code"), String("captured_code")] as [SmtTerm, SmtTerm];
	const executed = Bool("executed");
	const guards = [Implies(executed, eq(captured, recorded)), Implies(executed, eq(name, recorded_name)), Implies(executed, eq(seed, recorded_seed)), Implies(executed, eq(used, captured)), Implies(executed, eq(code, captured_code))];
	const claims = [Implies(executed, eq(used, recorded)), Implies(executed, eq(name, recorded_name)), Implies(executed, eq(seed, recorded_seed)), Implies(executed, eq(code, captured_code))];
	async function check(name: string, assumptions: SmtValue[], claim: SmtValue, expected: SmtCheckResult) {
		const solver = new Solver();
		solver.add(...assumptions, Not(claim));
		const actual = await solver.check();
		if (ne(actual, expected)) {
			throw new Error(`${name}: expected ${expected}, got ${actual}`);
		}
		print(`${(expected === unsat) ? "Proved" : "Expected counterexample"}: ${name}`);
	}
	for (const [label, claim] of (["input", "name", "seed", "callbacks"].map((item, index) => [item, at(claims, index)] as const))) {
		await check(`replay ${label} binding`, guards, claim, unsat);
	}
	for (const [index, claim_index] of ([0, 1, 2, 0, 3].entries())) {
		await check(`missing replay guard ${index}`, add(guards.slice(0, index), guards.slice(index + 1)), at(claims, claim_index), sat);
	}
}
