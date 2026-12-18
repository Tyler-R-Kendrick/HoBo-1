import type { Value as SmtValue, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	And,
	Bool,
	env,
	exit,
	Implies,
	Not,
	print,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	let failed, result, solver;
	const [initial, at_fallback, at_start, at_preview] = ["initial", "at_fallback", "at_start", "at_preview"].map((n) => Bool(n)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const [remote, fallback, started, previewed] = ["remote", "fallback", "started", "previewed"].map((n) => Bool(n)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const mutation = (env("HOBO_BUDGET_FALLBACK_MUTATION") ?? "");
	const premise = And(Implies(initial, at_fallback), Implies(at_fallback, at_start), Implies(at_fallback, at_preview), (mutation !== "early") ? Implies(remote, Not(initial)) : true, (mutation !== "fallback") ? Implies(fallback, Not(at_fallback)) : true, Implies(started, fallback), Implies(previewed, fallback), (mutation !== "start") ? Implies(started, Not(at_start)) : true, (mutation !== "preview") ? Implies(previewed, Not(at_preview)) : true);
	const obligations: [string, SmtValue][] = [["remote requires an unbudgeted request", Implies(remote, Not(initial))], ["budgeted fallback is refused", Implies(fallback, Not(at_fallback))], ["local start has no required budget", Implies(started, Not(at_start))], ["local preview has no required budget", Implies(previewed, Not(at_preview))]];
	const witness = new Solver();
	witness.add(premise, fallback, started, Not(initial), Not(at_fallback), Not(at_start));
	if (!((await witness.check()) === sat)) throw new Error("assertion failed");
	failed = false;
	for (const [label, obligation] of obligations) {
		solver = new Solver();
		solver.add(premise, Not(obligation));
		result = await solver.check();
		if (result === unsat) {
			print(`PASS ${label}`);
		} else {
			print(`FAIL ${label}: ${result} ${(result === sat) ? await solver.model() : await solver.reasonUnknown()}`);
			failed = true;
		}
	}
	print("SCOPE: observes monotonic budget requirements at discrete checks; does not verify the TypeScript or a remote Yard");
	exit(failed ? 1 : 0);
}
