import type { Value as SmtValue, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	add,
	bor,
	Float64,
	fpAdd,
	fpEQ,
	FPVal,
	ge,
	gt,
	Ints,
	le,
	lt,
	Not,
	print,
	RNE,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	async function check(name: string, assumptions: SmtValue[]) {
		const solver = new Solver();
		solver.set({ timeout: 10000 });
		solver.add(...assumptions);
		const actual = await solver.check();
		if (actual !== unsat) {
			throw new Error(`${name}: expected unsat, got ${actual}`);
		}
		print(`Proved: ${name}`);
	}
	const [iteration, bound] = Ints("iteration bound") as [SmtTerm, SmtTerm];
	await check("a uint32-bounded iteration advances without exceeding its bound", [ge(bound, 1), le(bound, 4294967295), ge(iteration, 0), lt(iteration, bound), bor(le(add(iteration, 1), iteration), gt(add(iteration, 1), bound))]);
	await check("the next uint32-bounded iteration stays within the exact integer range of binary64", [ge(bound, 1), le(bound, 4294967295), ge(iteration, 0), lt(iteration, bound), gt(add(iteration, 1), 9007199254740992)]);
	const value = FPVal(9007199254740992, Float64());
	await check("binary64 adding one at 2^53 rounds back to the same value", [Not(fpEQ(fpAdd(RNE(), value, FPVal(1, Float64())), value))]);
}
