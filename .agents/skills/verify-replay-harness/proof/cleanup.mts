import type { Value as SmtValue, CheckResult as SmtCheckResult } from "../../../../scripts/checks/smt.mts";
import {
	add,
	And,
	at,
	Bool,
	Implies,
	ne,
	Not,
	print,
	range,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const finished = Bool("finished");
	const installed = [Bool("clock_installed"), Bool("random_installed")];
	const restorable = [Bool("clock_restorable"), Bool("random_restorable")];
	const attempted = [Bool("clock_attempted"), Bool("random_attempted")];
	const restored = [Bool("clock_restored"), Bool("random_restored")];
	const guards = [Implies(And(finished, at(installed, 0)), at(attempted, 0)), Implies(And(at(attempted, 0), at(restorable, 0)), at(restored, 0)), Implies(Not(at(installed, 0)), at(restored, 0)), Implies(And(finished, at(installed, 1)), at(attempted, 1)), Implies(And(at(attempted, 1), at(restorable, 1)), at(restored, 1)), Implies(Not(at(installed, 1)), at(restored, 1))];
	const claims = range(2).map((i) => Implies(And(finished, at(restorable, i)), at(restored, i)));
	async function check(name: string, assumptions: SmtValue[], claim: SmtValue, expected: SmtCheckResult) {
		const solver = new Solver();
		solver.add(...assumptions, Not(claim));
		const actual = await solver.check();
		if (ne(actual, expected)) {
			throw new Error(`${name}: expected ${expected}, got ${actual}`);
		}
		print(`${(expected === unsat) ? "Proved" : "Expected counterexample"}: ${name}`);
	}
	for (const [index, name] of (["clock", "random"].entries())) {
		await check(`${name} cleanup`, guards, at(claims, index), unsat);
	}
	for (const [guard, claim] of [[0, 0], [1, 0], [3, 1], [4, 1]] as const) {
		await check(`missing cleanup guard ${guard}`, add(guards.slice(0, guard), guards.slice(guard + 1)), at(claims, claim), sat);
	}
}
