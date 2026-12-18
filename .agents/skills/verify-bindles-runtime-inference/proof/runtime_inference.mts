import type { Value as SmtValue, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	And,
	Bool,
	env,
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
	let failed, result, solver;
	const [has_oci_resource, has_wasm_resource, declared_oci, declared_wasm, http] = ["has_oci_resource", "has_wasm_resource", "declared_oci", "declared_wasm", "http"].map((name) => Bool(name)) as [SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const mutation = (env("HOBO_BINDLE_RUNTIME_MUTATION") ?? "");
	const oci = Or((mutation !== "drop_oci") ? has_oci_resource : false, (mutation !== "drop_declared") ? declared_oci : false, (mutation === "invent_oci") ? http : false);
	const wasm0 = Or((mutation !== "drop_wasm") ? has_wasm_resource : false, (mutation !== "drop_declared") ? declared_wasm : false, (mutation === "invent_wasm") ? http : false);
	const wasm = (mutation === "drop_mixed") ? And(wasm0, Not(oci)) : wasm0;
	const obligations: [string, SmtValue][] = [["OCI dependencies survive", Implies(has_oci_resource, oci)], ["Wasm dependencies survive", Implies(has_wasm_resource, wasm)], ["declared OCI survives", Implies(declared_oci, oci)], ["declared Wasm survives", Implies(declared_wasm, wasm)], ["ordinary HTTP adds no OCI requirement", Implies(And(Not(has_oci_resource), Not(declared_oci)), Not(oci))], ["ordinary HTTP adds no Wasm requirement", Implies(And(Not(has_wasm_resource), Not(declared_wasm)), Not(wasm))]];
	const witness = new Solver();
	witness.add(oci, wasm, has_oci_resource, has_wasm_resource);
	if (!(((await witness.check()) === sat) || (mutation === "drop_mixed"))) throw new Error("no mixed-runtime success witness");
	failed = false;
	for (const [label, obligation] of obligations) {
		solver = new Solver();
		solver.add(Not(obligation));
		result = await solver.check();
		if (result === unsat) {
			print(`PASS ${label}`);
		} else {
			print(`FAIL ${label}: ${result} ${(result === sat) ? await solver.model() : await solver.reasonUnknown()}`);
			failed = true;
		}
	}
	print("SCOPE: existential facts summarize an unbounded number of resources; collection and TypeScript refinement are assumptions");
	exit(failed ? 1 : 0);
}
