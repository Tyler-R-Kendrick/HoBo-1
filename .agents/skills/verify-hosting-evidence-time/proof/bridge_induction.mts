import type { Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	And,
	env,
	exit,
	ge,
	Int,
	le,
	Not,
	print,
	Real,
	sat,
	Solver,
	ToInt,
	ToReal,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const [observed, clock] = [Real("observed_milliseconds"), Int("clock_milliseconds")] as [SmtTerm, SmtTerm];
	const mutation = (env("HOSTING_BRIDGE_PROOF_MUTATION") ?? "");
	const accepted = And(ge(observed, 0), ge(clock, 0), (mutation === "truncate") ? le(ToInt(observed), clock) : le(observed, ToReal(clock)));
	const witness = new Solver();
	witness.add(accepted);
	if (!((await witness.check()) === sat)) throw new Error("assertion failed");
	const solver = new Solver();
	solver.add(accepted, Not(le(observed, ToReal(clock))));
	if ((await solver.check()) !== unsat) {
		print(`FAIL no future observation: ${await solver.model()}`);
		exit(1);
	}
	print("PASS no future observation: all exact-real observations and integer clocks satisfying the premises");
	print("SCOPE: clock accuracy, parsing, authority authenticity, other bridge checks and TypeScript refinement are not proven");
}
