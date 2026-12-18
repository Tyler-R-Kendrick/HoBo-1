import type { Value as SmtValue, CheckResult as SmtCheckResult } from "../../../../scripts/checks/smt.mts";
import {
	And,
	Bool,
	If,
	Implies,
	ne,
	Not,
	print,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const primitive = Bool("primitive");
	const nonempty = Bool("nonempty");
	const needs_nonempty = Bool("needs_nonempty");
	const check_primitive = Bool("check_primitive");
	const check_nonempty = Bool("check_nonempty");
	const accepted = And(Implies(check_primitive, primitive), Implies(check_nonempty, Implies(needs_nonempty, nonempty)));
	const valid = And(primitive, Implies(needs_nonempty, nonempty));
	async function check(name: string, assumptions: SmtValue[], expected: SmtCheckResult) {
		const solver = new Solver();
		solver.add(...assumptions);
		const actual = await solver.check();
		if (ne(actual, expected)) {
			throw new Error(`${name}: expected ${expected}, got ${actual}`);
		}
		print(`${(expected === unsat) ? "Proved" : "Expected counterexample"}: ${name}`);
	}
	await check("checks imply a primitive valid identity", [check_primitive, check_nonempty, accepted, Not(valid)], unsat);
	await check("without primitive check a boxed value can pass", [Not(check_primitive), check_nonempty, accepted, Not(primitive)], sat);
	await check("without nonempty check an empty identity can pass", [check_primitive, Not(check_nonempty), accepted, needs_nonempty, Not(nonempty)], sat);
	const captured_foreign = Bool("captured_foreign");
	const live_foreign = Bool("live_foreign");
	const use_capture = Bool("use_capture");
	const used_foreign = If(use_capture, captured_foreign, live_foreign);
	await check("checked captured journal never uses a foreign stream", [Not(captured_foreign), use_capture, used_foreign], unsat);
	await check("omitting stream validation can use foreign evidence", [use_capture, used_foreign], sat);
	await check("using a changed live journal can use foreign evidence", [Not(captured_foreign), Not(use_capture), used_foreign], sat);
}
