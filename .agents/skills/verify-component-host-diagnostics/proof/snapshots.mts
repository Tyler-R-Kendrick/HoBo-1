import type { Term as SmtTerm, Value as SmtValue, CheckResult as SmtCheckResult } from "../../../../scripts/checks/smt.mts";
import {
	Array,
	eq,
	Int,
	IntSort,
	ne,
	print,
	sat,
	Select,
	Solver,
	Store,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	async function check(name: string, assumptions: SmtValue[], expected: SmtCheckResult) {
		const solver = new Solver();
		solver.add(...assumptions);
		const actual = await solver.check();
		if (ne(actual, expected)) {
			throw new Error(`${name}: expected ${expected}, got ${actual}`);
		}
		print(`${(expected === unsat) ? "Proved" : "Expected counterexample"}: ${name}`);
	}
	const heap = Array("heap", IntSort(), IntSort());
	const [owner, returned, replacement] = [Int("owner"), Int("returned"), Int("replacement")] as [SmtTerm, SmtTerm, SmtTerm];
	const changed = ne(Select(Store(heap, returned, replacement), owner), Select(heap, owner));
	await check("writing a separate cell cannot change the owner cell", [ne(owner, returned), changed], unsat);
	await check("writing an aliased cell can change the owner cell", [eq(owner, returned), changed], sat);
	const [owner_array, returned_array] = [Int("owner_array"), Int("returned_array")] as [SmtTerm, SmtTerm];
	await check("distinct arrays can still contain an aliased mutable record", [ne(owner_array, returned_array), eq(owner, returned), changed], sat);
}
