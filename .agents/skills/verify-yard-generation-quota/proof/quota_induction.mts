import type { Value as SmtValue, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	add,
	And,
	ge,
	gt,
	Ints,
	le,
	lt,
	Not,
	print,
	sat,
	Solver,
	sub,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const [active, tenant, max_active, max_tenant] = Ints("active tenant max_active max_tenant") as [SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const base = [ge(active, 0), ge(tenant, 0), gt(max_active, 0), gt(max_tenant, 0), le(active, max_active), le(tenant, max_tenant)];
	async function prove(name: string, assumptions: SmtValue[], conclusion: SmtValue) {
		const witness = new Solver();
		witness.add(...assumptions);
		if ((await witness.check()) !== sat) {
			throw new Error(`${name}: premises have no witness`);
		}
		const solver = new Solver();
		solver.add(...assumptions, Not(conclusion));
		if ((await solver.check()) !== unsat) {
			throw new Error(`${name}: obligation failed: ${await solver.model()}`);
		}
		print(`PASS ${name}`);
	}
	async function counterexample(name: string, assumptions: SmtValue[], conclusion: SmtValue) {
		const solver = new Solver();
		solver.add(...assumptions, Not(conclusion));
		if ((await solver.check()) !== sat) {
			throw new Error(`${name}: expected counterexample missing`);
		}
		print(`Expected proof counterexample: ${name}`);
	}
	const post_reserve = And(le(add(active, 1), max_active), le(add(tenant, 1), max_tenant));
	await prove("reserve preserves both integer limits", add(base, [lt(active, max_active), lt(tenant, max_tenant)]), post_reserve);
	await prove("verified ready releases only an active slot", add(base, [gt(active, 0)]), And(ge(sub(active, 1), 0), le(sub(active, 1), max_active), le(tenant, max_tenant)));
	await prove("cancel releases one unclaimed active and tenant slot", add(base, [gt(active, 0), gt(tenant, 0)]), And(ge(sub(active, 1), 0), le(sub(active, 1), max_active), ge(sub(tenant, 1), 0), le(sub(tenant, 1), max_tenant)));
	await counterexample("cancel without an active slot", add(base, [gt(tenant, 0)]), ge(sub(active, 1), 0));
	await counterexample("cancel without a tenant slot", add(base, [gt(active, 0)]), ge(sub(tenant, 1), 0));
	await prove("a full tenant cannot reserve another Yard", [ge(tenant, max_tenant)], Not(lt(tenant, max_tenant)));
	await counterexample("missing concurrency guard", add(base, [lt(tenant, max_tenant)]), post_reserve);
	await counterexample("missing tenant guard", add(base, [lt(active, max_active)]), post_reserve);
	await counterexample("ready without a pending slot", base, ge(sub(active, 1), 0));
	print("SCOPE: exact integer counter abstraction; assumes atomic transitions, complete inventory, only unclaimed cancellation, verified readiness and unchanged limits; no TypeScript refinement");
}
