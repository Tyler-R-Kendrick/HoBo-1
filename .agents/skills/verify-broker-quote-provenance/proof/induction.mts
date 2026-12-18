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
	let failed, solver, witness;
	const [valid, attested, mutated, trusted] = ["valid", "attested", "mutated", "trusted"].map((name) => Bool(name)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const [quoted, bound, cap, budget, later_cap] = ["quoted", "bound", "cap", "budget", "later_cap"].map((name) => Real(name)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const mutation = (env("QUOTE_PROVENANCE_PROOF_MUTATION") ?? "");
	const base = And(ge(quoted, 0), ge(bound, 0), ge(cap, 0), ge(budget, 0), ge(later_cap, 0));
	const quote_allowed = And(base, valid, (mutation !== "attestation") ? attested : true, (mutation !== "mutation") ? Not(mutated) : true, (mutation !== "bound") ? ge(bound, quoted) : true, le(bound, (mutation === "policy") ? later_cap : cap), (mutation !== "budget") ? le(bound, budget) : true);
	const legacy_allowed = And(base, valid, (mutation !== "legacy") ? trusted : true, le(quoted, cap), le(quoted, budget));
	const obligations: [string, SmtValue, SmtValue][] = [["accepted quote is attested", quote_allowed, attested], ["accepted quote did not change", quote_allowed, Not(mutated)], ["liability covers quoted cost", quote_allowed, ge(bound, quoted)], ["liability fits the original cap", quote_allowed, le(bound, cap)], ["liability fits the original budget", quote_allowed, le(bound, budget)], ["legacy estimate requires explicit trust", legacy_allowed, trusted]];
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
			print(`PASS ${label}: all modeled exact-real inputs satisfying the premises`);
		}
	}
	print("SCOPE: host attestation truth, signatures, quote-to-work binding, number conversion, holds and TypeScript refinement are not proven");
	exit(failed ? 1 : 0);
}
