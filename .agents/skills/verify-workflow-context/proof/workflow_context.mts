import type { Value as SmtValue, CheckResult as SmtCheckResult } from "../../../../scripts/checks/smt.mts";
import {
	And,
	Bool,
	eq,
	Implies,
	ne,
	Not,
	print,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const input_ok = Bool("input_ok");
	const name_ok = Bool("name_ok");
	const seed_ok = Bool("seed_ok");
	const checked_input = Bool("checked_input");
	const checked_name = Bool("checked_name");
	const checked_seed = Bool("checked_seed");
	const accepted = And(Implies(checked_input, input_ok), Implies(checked_name, name_ok), Implies(checked_seed, seed_ok));
	const claim = And(input_ok, name_ok, seed_ok);
	async function check(name: string, assumptions: SmtValue[], expected: SmtCheckResult) {
		const solver = new Solver();
		solver.add(...assumptions);
		const actual = await solver.check();
		if (ne(actual, expected)) {
			throw new Error(`${name}: expected ${expected}, got ${actual}`);
		}
		print(`${(expected === unsat) ? "Proved" : "Expected counterexample"}: ${name}`);
	}
	await check("all checks imply valid context", [checked_input, checked_name, checked_seed, accepted, Not(claim)], unsat);
	await check("missing input check admits invalid input", [Not(checked_input), checked_name, checked_seed, accepted, Not(input_ok)], sat);
	await check("missing name check admits invalid name", [checked_input, Not(checked_name), checked_seed, accepted, Not(name_ok)], sat);
	await check("missing seed check admits invalid seed", [checked_input, checked_name, Not(checked_seed), accepted, Not(seed_ok)], sat);
	const captured = Bool("captured_original");
	const selected = Bool("selected_original");
	await check("captured selection preserves the original binding", [captured, eq(selected, captured), Not(selected)], unsat);
	await check("using a live binding can select a changed value", [captured, Not(selected)], sat);
}
