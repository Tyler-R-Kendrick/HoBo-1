import type { Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	add,
	env,
	exit,
	ge,
	gt,
	Ints,
	le,
	lt,
	Not,
	print,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const [start, delay, duration, end] = Ints("start delay duration end") as [SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const returned = add(start, delay);
	const assumptions = [ge(start, 0), ge(delay, 0), gt(duration, 0), le(add(start, duration), end), lt(returned, end)];
	if (env("CI_BUDGET_WINDOW_MUTATION") !== "omit-return-check") {
		assumptions.push(le(add(returned, duration), end));
	}
	const feasible = new Solver();
	feasible.add(...assumptions);
	if ((await feasible.check()) !== sat) {
		throw new Error("window assumptions are inconsistent or unknown");
	}
	const solver = new Solver();
	solver.add(...assumptions, Not(le(add(returned, duration), end)));
	const result = await solver.check();
	if (result !== unsat) {
		print(`FAIL: returned claim can outlast its funded window (${result})`);
		if (result === sat) {
			print(await solver.model());
		}
		exit(1);
	}
	print("PASS: returned work stays within the funded window under the stated check");
}
