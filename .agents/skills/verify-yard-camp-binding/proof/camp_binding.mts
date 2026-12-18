import type { Term as SmtTerm, Value as SmtValue } from "../../../../scripts/checks/smt.mts";
import {
	And,
	Bool,
	Concat,
	Contains,
	env,
	eq,
	exit,
	gt,
	If,
	Implies,
	Length,
	ne,
	Not,
	Or,
	PrefixOf,
	print,
	sat,
	Solver,
	String,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	let chosen, failed, result, solver;
	const [yard, requested, env_, child] = [String("yard"), String("requested"), String("env"), String("child")] as [SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const [has_id, has_env] = [Bool("has_id"), Bool("has_env")] as [SmtTerm, SmtTerm];
	const prefix = Concat(yard, "/");
	const qualified = Contains(requested, "/");
	const relative_valid = And(gt(Length(requested), 0), Not(qualified), ne(requested, "."), ne(requested, ".."));
	const qualified_valid = And(eq(requested, Concat(prefix, child)), gt(Length(child), 0), Not(Contains(child, "/")), ne(child, "."), ne(child, ".."));
	const env_valid = Or(Not(has_env), And(gt(Length(env_), 0), Not(Contains(env_, "/"))));
	const mutation = (env("YARD_CAMP_PROOF_MUTATION") ?? "");
	const scope_guard = If(qualified, (mutation !== "parent") ? qualified_valid : true, relative_valid);
	const environment_guard = (mutation !== "invalid") ? env_valid : true;
	const premise = And(gt(Length(yard), 0), environment_guard, Implies(has_id, scope_guard));
	const generated = Concat(prefix, "camp:", If(has_env, env_, "dev"));
	chosen = If(has_id, If(qualified, requested, Concat(prefix, requested)), generated);
	if (mutation === "explicit") {
		chosen = generated;
	}
	if (mutation === "environment") {
		chosen = If(has_id, If(qualified, requested, Concat(prefix, requested)), Concat(prefix, "camp:dev"));
	}
	const chosen_child = If(has_id, If(qualified, child, requested), Concat("camp:", If(has_env, env_, "dev")));
	const obligations: [string, SmtValue][] = [["selected Camp has the Yard prefix", PrefixOf(prefix, chosen)], ["selected Camp has the expected child", eq(chosen, Concat(prefix, chosen_child))], ["child is nonempty and unnested", And(gt(Length(chosen_child), 0), Not(Contains(chosen_child, "/")))], ["explicit identity is preserved", Implies(has_id, eq(chosen, If(qualified, requested, Concat(prefix, requested))))], ["generated identity uses requested environment", Implies(Not(has_id), eq(chosen, generated))], ["invalid environment is refused", env_valid]];
	const witness = new Solver();
	witness.add(premise, has_id, qualified, has_env);
	if ((await witness.check()) !== sat) {
		throw new Error("vacuous qualified Camp premise");
	}
	failed = false;
	const mutant_obligation = ({ parent: "selected Camp has the Yard prefix", explicit: "explicit identity is preserved", environment: "generated identity uses requested environment", invalid: "invalid environment is refused" })[mutation];
	for (const [label, obligation] of obligations) {
		if ((mutant_obligation !== undefined) && ne(label, mutant_obligation)) {
			continue;
		}
		solver = new Solver();
		solver.set({ timeout: 15000 });
		solver.add(premise, Not(obligation));
		result = await solver.check();
		if (result !== unsat) {
			print(`FAIL ${label}: ${result} ${((`${result}`) === "sat") ? await solver.model() : await solver.reasonUnknown()}`);
			failed = true;
		} else {
			print(`PASS ${label}`);
		}
	}
	print("SCOPE: string construction under stated input guards; no TypeScript refinement or Camp existence is proven");
	exit(failed ? 1 : 0);
}
