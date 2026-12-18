import type { Term as SmtTerm, Value as SmtValue } from "../../../../scripts/checks/smt.mts";
import {
	add,
	And,
	Bool,
	env,
	eq,
	exit,
	ge,
	gt,
	Not,
	print,
	Real,
	RealVal,
	sat,
	Solver,
	sub,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	let accepted, emits_cross, emits_recovery, exact, failed, next_crossed, solver, witness;
	const [spent, credit, amount, limit] = ["spent", "credit", "amount", "limit"].map((name) => Real(name)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const [wire_crossed, underflow] = [Bool("wire_crossed"), Bool("underflow")] as [SmtTerm, SmtTerm];
	const mutation = (env("BUDGET_ARITHMETIC_PROOF_MUTATION") ?? "");
	const before = ge(sub(spent, credit), limit);
	const premises = And(ge(spent, 0), ge(credit, 0), ge(amount, 0), gt(limit, 0));
	const obligations: [string, SmtValue, SmtValue][] = [];
	for (const [label, net] of [["usage", sub(add(spent, amount), credit)], ["credit", sub(sub(spent, credit), amount)]] as const) {
		exact = ge(net, limit);
		next_crossed = (mutation === "round") ? ge(add(net, RealVal("0.1")), limit) : exact;
		emits_cross = And(Not(before), next_crossed);
		emits_recovery = And(before, Not(next_crossed));
		accepted = (mutation === "wire") ? true : And(Not(underflow), eq(wire_crossed, next_crossed));
		obligations.push(...[[`${label} crossing equals the exact comparison`, premises, eq(next_crossed, exact)], [`${label} accepted wire preserves the decision`, And(premises, accepted), And(Not(underflow), eq(wire_crossed, exact))]] as [string, SmtValue, SmtValue][]);
		if (eq(label, "usage")) {
			obligations.push(["usage crossing notification is justified", And(premises, emits_cross), exact]);
			obligations.push(["usage cannot produce a recovery", premises, Not(emits_recovery)]);
		} else {
			obligations.push(["credit recovery notification is justified", And(premises, emits_recovery), Not(exact)]);
			obligations.push(["credit cannot produce a crossing", premises, Not(emits_cross)]);
		}
	}
	failed = false;
	for (const [label, premise, conclusion] of obligations) {
		witness = new Solver();
		witness.add(premise);
		if (!((await witness.check()) === sat)) throw new Error(`vacuous premise: ${label}`);
		solver = new Solver();
		solver.add(premise, Not(conclusion));
		if ((await solver.check()) !== unsat) {
			print(`FAIL ${label}: ${await solver.model()}`);
			failed = true;
		} else {
			print(`PASS ${label}: all exact-real values satisfying the premises`);
		}
	}
	print("SCOPE: decimal parsing, numeric conversion, event authenticity, concurrent journal writes and TypeScript refinement are not proven");
	exit(failed ? 1 : 0);
}
