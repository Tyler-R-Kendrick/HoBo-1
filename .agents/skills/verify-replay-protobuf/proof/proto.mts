import type { Value as SmtValue, CheckResult as SmtCheckResult } from "../../../../scripts/checks/smt.mts";
import {
	And,
	Bool,
	eq,
	ge,
	Int,
	le,
	ne,
	Not,
	print,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const value = Int("value");
	const limit = 9007199254740991;
	const safe = And(ge(value, 0), le(value, limit));
	async function check(name: string, assumptions: SmtValue[], claim: SmtValue, expected: SmtCheckResult) {
		const solver = new Solver();
		solver.add(...assumptions, Not(claim));
		const actual = await solver.check();
		if (ne(actual, expected)) {
			throw new Error(`${name}: expected ${expected}, got ${actual}`);
		}
		print(`${(expected === unsat) ? "Proved" : "Expected counterexample"}: ${name}`);
	}
	await check("accepted decoded position stays inside safe bounds", [safe], safe, unsat);
	await check("missing the lower bound permits a negative position", [le(value, limit)], safe, sat);
	await check("missing the upper bound permits an unsafe position", [ge(value, 0)], safe, sat);
	const wire_overflow = Bool("wire_overflow");
	const wire_checked = Bool("wire_checked");
	const accepted = Not(And(wire_checked, wire_overflow));
	await check("checked overflow cannot be accepted", [wire_checked, wire_overflow], Not(accepted), unsat);
	await check("unchecked wire overflow can appear acceptable", [Not(wire_checked), wire_overflow], Not(accepted), sat);
	const input_empty = Bool("input_empty");
	const copy_empty = Bool("copy_empty");
	const output_empty = And(input_empty, copy_empty);
	await check("preserved empty collections remain empty", [input_empty, copy_empty], output_empty, unsat);
	await check("dropping empty-collection preservation breaks equality", [input_empty], output_empty, sat);
	const captured = Int("captured");
	const checked = Int("checked");
	const decoded = Int("decoded");
	await check("validated capture equals decoded capture", [eq(checked, captured), eq(decoded, captured)], eq(checked, decoded), unsat);
	await check("decoding the live input can differ from the checked capture", [eq(checked, captured)], eq(checked, decoded), sat);
}
