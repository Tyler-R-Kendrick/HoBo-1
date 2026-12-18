import type { Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	add,
	And,
	env,
	eq,
	exit,
	ge,
	gt,
	If,
	Implies,
	Ints,
	le,
	lt,
	ne,
	Not,
	print,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const [previous, stale] = Ints("previous stale") as [SmtTerm, SmtTerm];
	const maximum = 4294967295;
	const assumptions = [ge(previous, 0), le(previous, maximum), gt(stale, 0), le(stale, previous)];
	const mutation = env("FLEET_DELIVERY_PROOF_MUTATION") ?? "";
	if (!(["omit-limit-guard", "wrap"]).includes(mutation)) {
		assumptions.push(lt(previous, maximum));
	}
	const new_ = (mutation === "wrap") ? If(eq(previous, maximum), 1, add(previous, 1)) : add(previous, 1);
	const obligation = And(gt(new_, previous), le(new_, maximum), Implies(gt(stale, 0), ne(stale, new_)));
	const solver = new Solver();
	solver.add(...assumptions, Not(obligation));
	const result = await solver.check();
	if (result !== unsat) {
		print(`FAIL: monotonic delivery fence obligation (${result})`);
		if (result === sat) {
			print(await solver.model());
		}
		exit(1);
	}
	print("PASS: each bounded monotonic fence is distinct from every earlier fence");
}
