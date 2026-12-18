import type { Value as SmtValue, CheckResult as SmtCheckResult } from "../../../../scripts/checks/smt.mts";
import {
	add,
	Bool,
	eq,
	If,
	Int,
	ne,
	Not,
	print,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const original = Int("original");
	const replacement = Int("replacement");
	const detached = Bool("detached");
	const vector_changed = Bool("vector_changed");
	const entry_changed = Bool("entry_changed");
	const seed_changed = Bool("seed_changed");
	const input_after = replacement;
	const reported = If(vector_changed, replacement, If(entry_changed, replacement, If(detached, original, input_after)));
	async function check(name: string, assumptions: SmtValue[], claim: SmtValue, expected: SmtCheckResult) {
		const solver = new Solver();
		solver.add(...assumptions, Not(claim));
		const actual = await solver.check();
		if (ne(actual, expected)) {
			throw new Error(`${name}: expected ${expected}, got ${actual}`);
		}
		print(`${(expected === unsat) ? "Proved" : "Expected counterexample"}: ${name}`);
	}
	const base = [ne(original, replacement)];
	await check("detached immutable position remains the validated value", add(base, [detached, Not(vector_changed), Not(entry_changed)]), eq(reported, original), unsat);
	await check("aliased input can change the reported position", add(base, [Not(vector_changed), Not(entry_changed)]), eq(reported, original), sat);
	await check("writable vector can change the reported position", add(base, [detached, Not(entry_changed)]), eq(reported, original), sat);
	await check("writable entry can change the reported position", add(base, [detached, Not(vector_changed)]), eq(reported, original), sat);
	await check("protected seed stays unchanged", [Not(seed_changed)], Not(seed_changed), unsat);
	await check("unprotected seed can be changed", [], Not(seed_changed), sat);
}
