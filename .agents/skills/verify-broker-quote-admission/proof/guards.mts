import type { Value as SmtValue, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	And,
	Bool,
	env,
	exit,
	ge,
	le,
	Not,
	print,
	Real,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	let failed, solver;
	const [fresh, environment, catalog, confirmed] = ["fresh", "environment", "catalog", "confirmed"].map((n) => Bool(n)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const [quoted, bound, gate, held, cap, budget] = ["quoted", "bound", "gate", "held", "cap", "budget"].map((n) => Real(n)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const mutation = (env("BROKER_ADMISSION_PROOF_MUTATION") ?? "");
	const base = And(ge(quoted, 0), ge(bound, quoted), ge(cap, 0), ge(budget, 0), le(bound, cap), le(bound, budget));
	const premise = And(base, (mutation !== "fresh") ? fresh : true, (mutation !== "environment") ? environment : true, (mutation !== "catalog") ? catalog : true, (mutation !== "hold") ? confirmed : true, (mutation !== "gate") ? ge(gate, bound) : true, (mutation !== "amount") ? ge(held, bound) : true);
	const obligations: [string, SmtValue][] = [["quote remains fresh", fresh], ["environment remains approved", environment], ["catalog remains current", catalog], ["new hold confirmed", confirmed], ["gate sees liability", ge(gate, bound)], ["hold covers liability", ge(held, bound)], ["liability covers quote", ge(bound, quoted)], ["liability fits cap", le(bound, cap)], ["liability fits budget", le(bound, budget)]];
	const witness = new Solver();
	witness.add(premise);
	if (!((await witness.check()) === sat)) throw new Error("vacuous admission premise");
	failed = false;
	for (const [label, conclusion] of obligations) {
		solver = new Solver();
		solver.add(premise, Not(conclusion));
		if ((await solver.check()) !== unsat) {
			print(`FAIL ${label}: ${await solver.model()}`);
			failed = true;
		} else {
			print(`PASS ${label}: all modeled exact-real inputs satisfying the guards`);
		}
	}
	print("SCOPE: assumes honest host evidence, accurate bound and hold confirmation; no implementation refinement, shared storage or provider effects are proven");
	exit(failed ? 1 : 0);
}
