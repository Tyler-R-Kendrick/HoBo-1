import type { Value as SmtValue, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	And,
	Bool,
	env,
	eq,
	exit,
	Implies,
	Ints,
	Not,
	print,
	sat,
	Solver,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const active = Bool("active");
	const [bucket_unit, bucket_period, claim_unit, claim_period, next_unit, next_period] = Ints("bucket_unit bucket_period claim_unit claim_period next_unit next_period") as [SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	function safe(is_active: SmtValue, unit: SmtValue, period: SmtValue, bound_unit: SmtValue, bound_period: SmtValue) {
		return Implies(is_active, And(eq(unit, bound_unit), eq(period, bound_period)));
	}
	async function prove(name: string, assumptions: SmtValue[], conclusion: SmtValue) {
		const witness = new Solver();
		witness.add(...assumptions);
		const witness_result = await witness.check();
		if (witness_result === sat) {
		} else if (witness_result !== unsat) {
			throw new Error(`${name}: assumptions are unknown`);
		} else {
			throw new Error(`${name}: assumptions are unsatisfiable`);
		}
		const solver = new Solver();
		solver.add(...assumptions, Not(conclusion));
		const result = await solver.check();
		if (result === unsat) {
			print(`PASS ${name}: all abstract scope values satisfying the assumptions`);
			return true;
		}
		if (result === sat) {
			print(`FAIL ${name}: sat`);
			print(await solver.model());
			return false;
		}
		throw new Error(`${name}: solver returned unknown`);
	}
	const mutation = env("BROKER_SCOPE_PROOF_MUTATION");
	const configure_guards = [];
	const replay_guards = [];
	if (mutation !== "omit-unit") {
		configure_guards.push(Implies(active, eq(next_unit, bucket_unit)));
		replay_guards.push(Implies(active, eq(next_unit, claim_unit)));
	}
	if (mutation !== "omit-period") {
		configure_guards.push(Implies(active, eq(next_period, bucket_period)));
		replay_guards.push(Implies(active, eq(next_period, claim_period)));
	}
	if (mutation !== "omit-unit") {
		configure_guards.push(Implies(Not(active), eq(next_unit, bucket_unit)));
	}
	if (mutation !== "omit-period") {
		configure_guards.push(Implies(Not(active), eq(next_period, bucket_period)));
	}
	const state = safe(active, bucket_unit, bucket_period, claim_unit, claim_period);
	const checks = [await prove("admit claim in the observed scope", [Not(active), eq(claim_unit, bucket_unit), eq(claim_period, bucket_period), eq(next_unit, bucket_unit), eq(next_period, bucket_period)], And(eq(next_unit, claim_unit), eq(next_period, claim_period))), await prove("revise scope while retaining active claims", [active, state, ...configure_guards], And(eq(next_unit, claim_unit), eq(next_period, claim_period))), await prove("accept compatible replay", [active, state, ...replay_guards], And(eq(next_unit, claim_unit), eq(next_period, claim_period))), await prove("remove a terminal claim from the active projection", [Not(active), eq(claim_unit, bucket_unit), eq(claim_period, bucket_period), ...configure_guards], And(eq(next_unit, claim_unit), eq(next_period, claim_period)))];
	exit(checks.every(Boolean) ? 0 : 1);
}
