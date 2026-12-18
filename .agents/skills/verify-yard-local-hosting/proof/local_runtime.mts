import type { Term as SmtTerm, Value as SmtValue } from "../../../../scripts/checks/smt.mts";
import {
	And,
	Bool,
	BoolSort,
	Const,
	DeclareSort,
	env,
	eq,
	exit,
	Function,
	Implies,
	Not,
	print,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	let failed, result, solver;
	const Requirements = DeclareSort("Requirements");
	const Host = DeclareSort("Host");
	const [empty, derived_before, derived_during, derived_after, declared_before, declared_during, declared_after] = ["empty", "derived_before", "derived_during", "derived_after", "declared_before", "declared_during", "declared_after"].map((name) => Const(name, Requirements)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const local_host = Const("local_host", Host);
	const local_declarations = Function("local_declarations", Requirements, BoolSort());
	const host_for = Function("host_for", Requirements, Requirements, Host);
	const [authorized, resolved] = [Bool("authorized"), Bool("resolved")] as [SmtTerm, SmtTerm];
	const mutation = (env("HOBO_LOCAL_RUNTIME_MUTATION") ?? "");
	const premise = And((mutation !== "derived") ? Implies(authorized, eq(derived_before, empty)) : true, (mutation !== "declared") ? Implies(authorized, local_declarations(declared_before)) : true, (mutation !== "derived_during") ? Implies(authorized, eq(derived_during, derived_before)) : true, (mutation !== "declared_during") ? Implies(authorized, eq(declared_during, declared_before)) : true, (mutation !== "approval") ? Implies(resolved, authorized) : true, (mutation !== "derived_handoff") ? Implies(resolved, eq(derived_after, derived_before)) : true, (mutation !== "declared_handoff") ? Implies(resolved, eq(declared_after, declared_before)) : true, (mutation !== "mapping") ? Implies(local_declarations(declared_before), eq(host_for(empty, declared_before), local_host)) : true);
	const obligations: [string, SmtValue][] = [["local execution host", Implies(resolved, eq(host_for(derived_before, declared_before), local_host))], ["local derived requirements", Implies(resolved, eq(derived_before, empty))], ["local declared requirements", Implies(resolved, local_declarations(declared_before))], ["derived stable during approval", Implies(resolved, eq(derived_during, derived_before))], ["declared stable during approval", Implies(resolved, eq(declared_during, declared_before))], ["derived stable at handoff", Implies(resolved, eq(derived_after, derived_before))], ["declared stable at handoff", Implies(resolved, eq(declared_after, declared_before))]];
	const witness = new Solver();
	witness.add(premise, authorized, resolved, eq(derived_before, empty), local_declarations(declared_before), eq(derived_during, derived_before), eq(declared_during, declared_before), eq(derived_after, derived_before), eq(declared_after, declared_before));
	if (!((await witness.check()) === sat)) throw new Error("no successful local placement witness");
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
	print("SCOPE: assumes runtime collection, equality and local-host mapping are truthful; does not prove TypeScript refinement or execution after return");
	exit(failed ? 1 : 0);
}
