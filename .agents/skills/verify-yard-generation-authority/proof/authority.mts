import type { Value as SmtValue, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	add,
	And,
	Bool,
	Const,
	DeclareSort,
	env,
	eq,
	exit,
	Implies,
	Not,
	Or,
	print,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	let failed, obligations, result, solver;
	const Connector = DeclareSort("Connector");
	const [selected, called] = [Const("selected", Connector), Const("called", Connector)] as [SmtTerm, SmtTerm];
	const [policy, runtime, connector, effect_current, post_current, held, executed, issued] = ["policy", "runtime", "connector", "effect_current", "post_current", "held", "executed", "issued"].map((n) => Bool(n)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const [mark_available, uncertain, reported] = ["mark_available", "uncertain", "reported"].map((n) => Bool(n)) as [SmtTerm, SmtTerm, SmtTerm];
	const [snapshot_available, resolution_started] = [Bool("snapshot_available"), Bool("resolution_started")] as [SmtTerm, SmtTerm];
	const mutation = (env("YARD_GENERATION_AUTHORITY_MUTATION") ?? "");
	const guards: [string, SmtValue][] = [["policy", policy], ["runtime", runtime], ["connector", connector], ["effect", effect_current], ["hold", held]];
	const premise = And(...guards.map(([name, guard]) => (mutation !== name) ? Implies(executed, guard) : true), (mutation !== "snapshot") ? Implies(resolution_started, snapshot_available) : true, (mutation !== "post") ? Implies(issued, post_current) : true, (mutation !== "pin") ? Implies(executed, eq(called, selected)) : true, (mutation !== "mark") ? Implies(And(executed, Not(post_current), mark_available), uncertain) : true, (mutation !== "report") ? Implies(And(executed, Not(post_current), Not(mark_available)), reported) : true);
	obligations = guards.map(([name, guard]): [string, SmtValue] => [name, Implies(executed, guard)]);
	obligations = add(obligations, [["runtime snapshot", Implies(resolution_started, snapshot_available)], ["current receipt", Implies(issued, post_current)], ["pinned connector", Implies(executed, eq(called, selected))], ["reconcile changed authority", Implies(And(executed, Not(post_current)), Or(uncertain, reported))]]);
	const witness = new Solver();
	witness.add(premise, executed, issued, resolution_started, snapshot_available, policy, runtime, connector, effect_current, post_current, held, eq(called, selected));
	if (!((await witness.check()) === sat)) throw new Error("no successful generation witness");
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
	print("SCOPE: assumes truthful identity and policy snapshots, atomic local comparisons and pinned callable behavior; does not prove TypeScript refinement, remote effects or liveness");
	exit(failed ? 1 : 0);
}
