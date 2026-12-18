import type { Value as SmtValue, CheckResult as SmtCheckResult, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	add,
	band,
	Consts,
	DeclareSort,
	eq,
	If,
	K,
	ne,
	Not,
	print,
	sat,
	Select,
	Solver,
	Store,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const Name = DeclareSort("Name");
	const [old_id, old_alias, new_id, new_alias] = Consts("old_id old_alias new_id new_alias", Name) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const has_alias = Store(K(Name, false), old_alias, true);
	const alias_target = Store(K(Name, old_id), old_alias, old_id);
	const next_has_alias = Store(has_alias, new_alias, true);
	const next_target = Store(alias_target, new_alias, new_id);
	function lookup(name: SmtValue) {
		return If(Select(next_has_alias, name), Select(next_target, name), name);
	}
	async function check(name: string, assumptions: SmtValue[], expected: SmtCheckResult) {
		const solver = new Solver();
		solver.add(...assumptions);
		const result = await solver.check();
		if (ne(result, expected)) {
			throw new Error(`${name}: expected ${expected}, got ${result}`);
		}
		print(`${(expected === unsat) ? "Proved" : "Expected witness"}: ${name}`);
	}
	const base = [ne(old_id, old_alias), ne(new_id, old_id)];
	const guards = [ne(new_id, old_alias), ne(new_alias, old_id), ne(new_alias, old_alias)];
	await check("valid distinct names exist", add(base, guards), sat);
	await check("guarded insertion preserves old names and the new ID", add(add(base, guards), [Not(band(band(eq(lookup(old_id), old_id), eq(lookup(old_alias), old_id)), eq(lookup(new_id), new_id)))]), unsat);
	await check("an alias colliding with the old ID changes its lookup", add(base, [eq(new_alias, old_id), ne(lookup(old_id), old_id)]), sat);
	await check("an ID colliding with the old alias cannot resolve to itself", add(base, [eq(new_id, old_alias), ne(new_alias, old_alias), ne(lookup(new_id), new_id)]), sat);
}
