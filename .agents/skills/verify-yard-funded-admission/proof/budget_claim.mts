import type { Term as SmtTerm, Value as SmtValue } from "../../../../scripts/checks/smt.mts";
import {
	add,
	And,
	at,
	Bool,
	env,
	eq,
	exit,
	ge,
	Implies,
	Int,
	Not,
	print,
	sat,
	Solver,
	String,
	unknown,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	let failed, result, solver, witness;
	const mutation = (env("YARD_BUDGET_CLAIM_PROOF_MUTATION") ?? "");
	const fields = ["reservation", "request", "quote", "quote_digest", "identity", "execution", "amount"];
	const stages = ["returned", "stored", "boundary"];
	const expected = Object.fromEntries(fields.map((field) => [field, eq(field, "amount") ? Int("expected_amount") : String("expected_" + field)]));
	const observed = Object.fromEntries(stages.map((stage) => [stage, Object.fromEntries(fields.map((field) => [field, eq(field, "amount") ? Int(stage + "_amount") : String(add(stage + "_", field))]))]));
	const [called, unknown, rejected, reported] = ["called", "unknown", "rejected", "reported"].map((name) => Bool(name)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const guards = stages.flatMap((stage) => fields.filter((field) => (mutation !== stage) && (mutation !== field)).map((field) => eq(at(at(observed, stage), field), at(expected, field))));
	const premise = And(ge(at(expected, "amount"), 0), Implies(called, And(...guards)), (mutation !== "unknown_stop") ? Implies(unknown, Not(called)) : true, (mutation !== "unknown_report") ? Implies(unknown, And(rejected, reported)) : true);
	const obligations = add(stages.flatMap((stage) => fields.map((field): [string, SmtValue] => [add(stage + " ", field), Implies(called, eq(at(at(observed, stage), field), at(expected, field)))])), [["unknown claim does not call the provider", Implies(unknown, Not(called))], ["unknown claim is rejected and reported", Implies(unknown, And(rejected, reported))]]);
	witness = new Solver();
	witness.add(premise, called, Not(unknown));
	if (!((await witness.check()) === sat)) throw new Error("assertion failed");
	witness = new Solver();
	witness.add(premise, unknown);
	if (!((await witness.check()) === sat)) throw new Error("assertion failed");
	failed = false;
	for (const [label, conclusion] of obligations) {
		solver = new Solver();
		solver.add(premise, Not(conclusion));
		result = await solver.check();
		if (result === unsat) {
			print("PASS", label);
		} else {
			print(`FAIL ${label}: ${result} ${(result === sat) ? await solver.model() : await solver.reasonUnknown()}`);
			failed = true;
		}
	}
	print("SCOPE: unbounded abstract identities and integer amounts; assumes truthful, stable observations and that the listed guards gate provider dispatch; does not prove TypeScript refinement or external provider behavior");
	exit(failed ? 1 : 0);
}
