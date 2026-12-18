import type { Value as SmtValue, CheckResult as SmtCheckResult, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	add,
	BitVecs,
	BitVecVal,
	bxor,
	eq,
	ge,
	gt,
	Int,
	LShR,
	lt,
	mod,
	mul,
	ne,
	print,
	Reals,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	let mixed, restored;
	async function check(name: string, assumptions: SmtValue[], expected: SmtCheckResult) {
		const solver = new Solver();
		solver.set({ timeout: 10000 });
		solver.add(...assumptions);
		const actual = await solver.check();
		if (ne(actual, expected)) {
			throw new Error(`${name}: expected ${expected}, got ${actual}`);
		}
		print(`${(expected === unsat) ? "Proved" : "Expected counterexample"}: ${name}`);
	}
	const [state, other] = BitVecs("state other", 32) as [SmtTerm, SmtTerm];
	const increment = BitVecVal(2654435769, 32);
	await check("the 32-bit state increment is injective", [ne(state, other), eq(add(state, increment), add(other, increment))], unsat);
	const steps = Int("steps");
	await check("the state cannot repeat before 2^32 increments", [gt(steps, 0), lt(steps, 4294967296), eq(mod(mul(steps, 2654435769), 4294967296), 0)], unsat);
	for (const [multiplier, inverse] of [[569420461, 859588901], [1935289751, 2534613543]] as const) {
		await check(`multiplier 0x${(multiplier).toString(16)} has a 32-bit inverse`, [ne(mul(mul(state, multiplier), inverse), state)], unsat);
	}
	for (const shift of [15, 16]) {
		mixed = bxor(state, LShR(state, shift));
		restored = bxor(mixed, LShR(mixed, shift));
		if (eq(shift, 15)) {
			restored = bxor(restored, LShR(mixed, 30));
		}
		await check(`xor-right-shift ${shift} has a 32-bit inverse`, [ne(restored, state)], unsat);
	}
	const [r, bound] = Reals("r bound") as [SmtTerm, SmtTerm];
	await check("a nonnegative draw times a positive bound is nonnegative", [ge(r, 0), lt(r, 1), ge(bound, 1), lt(mul(r, bound), 0)], unsat);
	await check("a draw below one times a positive bound stays below the bound", [ge(r, 0), lt(r, 1), ge(bound, 1), ge(mul(r, bound), bound)], unsat);
	await check("without a positive bound a product can be negative", [gt(r, 0), lt(r, 1), lt(bound, 0), lt(mul(r, bound), 0)], sat);
}
