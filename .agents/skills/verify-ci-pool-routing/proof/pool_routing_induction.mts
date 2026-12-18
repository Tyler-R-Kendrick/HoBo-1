import type { Value as SmtValue, Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	add,
	And,
	Bool,
	div,
	env,
	eq,
	exit,
	ge,
	gt,
	If,
	Implies,
	Int,
	Ints,
	le,
	lt,
	mul,
	ne,
	Not,
	Or,
	print,
	Real,
	sat,
	Solver,
	sub,
	ToInt,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	let metered, prepaid_weight, prob_weight;
	const MUTATION = (env("POOL_PROOF_MUTATION") ?? "none");
	async function prove(name: string, assumptions: SmtValue[], conclusion: SmtValue) {
		const witness = new Solver();
		witness.add(...assumptions);
		if ((await witness.check()) !== sat) {
			throw new Error(`${name}: assumptions are unsatisfiable or unknown`);
		}
		const solver = new Solver();
		solver.add(...assumptions, Not(conclusion));
		const result = await solver.check();
		if (result !== unsat) {
			print(`FAIL ${name}: ${result}`);
			if (result === sat) {
				print(await solver.model());
			}
			return false;
		}
		print(`PASS ${name}`);
		return true;
	}
	const healthy = Bool("healthy");
	const [free, k, j, t, n, total] = Ints("free k j t n total") as [SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const [p_prev, p_k, p_j, p_n, w_k] = Ints("p_prev p_k p_j p_n w_k") as [SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	function standing(h: SmtValue, idle: SmtValue, share: SmtValue, sample: SmtValue) {
		let proven;
		const admitted = And(gt(share, 0), ge(sample, 0), lt(sample, share));
		proven = Or(eq(h, 3), And(eq(h, 1), gt(idle, 0)));
		if (MUTATION === "admit-down") {
			proven = Or(proven, eq(h, 0));
		}
		if (MUTATION === "unproven-zero") {
			proven = eq(h, 3);
		}
		if (MUTATION === "no-evidence-admitted") {
			return If(eq(h, 0), If(proven, 2, 0), If(proven, 2, If(admitted, 1, 0)));
		}
		return If(eq(h, 0), If(proven, 2, 0), If(proven, 2, If(And(eq(h, 2), admitted), 1, 0)));
	}
	function weight(is_healthy: SmtValue, slots: SmtValue) {
		return If(And(is_healthy, gt(slots, 0)), slots, 0);
	}
	function holds(ticket: SmtValue, prefix: SmtValue) {
		return (MUTATION === "off-by-one") ? le(ticket, prefix) : lt(ticket, prefix);
	}
	const checks = [];
	checks.push(await prove("weight is a healthy pool's free slots or nothing", [], And(ge(weight(healthy, free), 0), le(weight(healthy, free), If(gt(free, 0), free, 0)), Implies(gt(weight(healthy, free), 0), And(healthy, ge(free, 1))))));
	checks.push(await prove("prefix monotone: base", [eq(p_j, p_k)], le(p_j, p_k)));
	checks.push(await prove("prefix monotone: step", [le(p_j, p_k), ge(w_k, 0)], le(p_j, add(p_k, w_k))));
	checks.push(await prove("prefix nonnegative: step", [ge(p_prev, 0), ge(w_k, 0)], ge(add(p_prev, w_k), 0)));
	const owner_interval = And(le(p_prev, t), lt(t, p_k));
	const least = And(holds(t, p_k), Not(holds(t, p_prev)));
	checks.push(await prove("least holder lies in its interval", [eq(p_k, add(p_prev, w_k)), ge(w_k, 0), least], owner_interval));
	checks.push(await prove("no earlier pool holds a ticket in pool k's interval", [le(p_j, p_prev), owner_interval], Not(holds(t, p_j))));
	checks.push(await prove("owner is healthy with a free slot", [eq(p_k, add(p_prev, weight(healthy, free))), ge(p_prev, 0), least], And(healthy, ge(free, 1))));
	const [h, idle] = Ints("h idle") as [SmtTerm, SmtTerm];
	const [share, sample] = [Real("share"), Real("sample")] as [SmtTerm, SmtTerm];
	const st = standing(h, idle, share, sample);
	checks.push(await prove("a down pool is excluded", [eq(h, 0)], eq(st, 0)));
	checks.push(await prove("a quiet pool with an idle runner is proven", [eq(h, 1), ge(idle, 1)], eq(st, 2)));
	checks.push(await prove("a sampled-in degraded pool is probational, a sampled-out one excluded", [eq(h, 2), gt(share, 0), le(share, 1), ge(sample, 0), lt(sample, 1)], eq(st, If(lt(sample, share), 1, 0))));
	checks.push(await prove("a quiet pool with no runner listed has no evidence and is excluded", [eq(h, 1), le(idle, 0), ge(share, 0), le(share, 1), ge(sample, 0), lt(sample, 1)], eq(st, 0)));
	const [proven_slots, prob_free] = Ints("proven_slots prob_free") as [SmtTerm, SmtTerm];
	const tier_proven = gt(proven_slots, 0);
	prob_weight = If(tier_proven, 0, If(gt(prob_free, 0), prob_free, 0));
	if (MUTATION === "probational-equal") {
		prob_weight = If(gt(prob_free, 0), prob_free, 0);
	}
	checks.push(await prove("no ticket reaches a probational pool while a proven pool has a slot", [ge(proven_slots, 1), ge(prob_free, 0)], eq(prob_weight, 0)));
	checks.push(await prove("pool k holds exactly its weight in tickets", [eq(p_k, add(p_prev, w_k)), ge(w_k, 0)], And(eq(sub(p_k, p_prev), w_k), Implies(gt(w_k, 0), And(le(p_prev, p_prev), lt(p_prev, p_k))))));
	checks.push(await prove("no capacity anywhere when the total is zero", [eq(p_k, add(p_prev, w_k)), ge(p_prev, 0), le(p_k, p_n), ge(w_k, 0), eq(p_n, 0)], eq(w_k, 0)));
	checks.push(await prove("a pool with weight makes the total positive", [eq(p_k, add(p_prev, w_k)), ge(p_prev, 0), le(p_k, p_n), gt(w_k, 0)], gt(p_n, 0)));
	const u = Real("u");
	const raw = ToInt(mul(u, total));
	const ticket = If(lt(raw, sub(total, 1)), raw, sub(total, 1));
	checks.push(await prove("a draw buys a ticket inside the total", [ge(u, 0), lt(u, 1), ge(total, 1)], And(ge(ticket, 0), lt(ticket, total))));
	const [running, cap, slots] = Ints("running cap slots") as [SmtTerm, SmtTerm, SmtTerm];
	const inv = And(ge(free, 0), ge(running, 0), le(add(free, running), cap));
	const pick_free = (MUTATION === "no-decrement") ? free : sub(free, 1);
	checks.push(await prove("capacity: pick", [inv, ge(free, 1)], And(ge(pick_free, 0), ge(add(running, 1), 0), le(add(add(pick_free, running), 1), cap))));
	checks.push(await prove("capacity: finish", [inv, ge(running, 1)], And(ge(add(free, 1), 0), ge(sub(running, 1), 0), le(sub(add(add(free, 1), running), 1), cap))));
	checks.push(await prove("capacity: observed change", [inv, ge(slots, 0), le(slots, sub(cap, running))], And(ge(slots, 0), le(add(slots, running), cap))));
	const [h1, h2] = [Bool("h1"), Bool("h2")] as [SmtTerm, SmtTerm];
	const [f1, f2] = Ints("f1 f2") as [SmtTerm, SmtTerm];
	const merged_h = (MUTATION !== "merge-best") ? And(h1, h2) : Or(h1, h2);
	const merged_f = (MUTATION !== "merge-best") ? If(lt(f1, f2), f1, f2) : If(gt(f1, f2), f1, f2);
	checks.push(await prove("a merged label is no healthier and no larger than either observation", [], And(Implies(merged_h, And(h1, h2)), le(merged_f, f1), le(merged_f, f2))));
	const [free_slots, prepaid_free] = Ints("free_slots prepaid_free") as [SmtTerm, SmtTerm];
	prepaid_weight = If(gt(free_slots, 0), 0, If(gt(prepaid_free, 0), prepaid_free, 0));
	if (MUTATION === "cross-class") {
		prepaid_weight = If(gt(prepaid_free, 0), prepaid_free, 0);
	}
	checks.push(await prove("no ticket reaches a prepaid pool while a free pool has an admitted slot", [ge(free_slots, 1), ge(prepaid_free, 0)], eq(prepaid_weight, 0)));
	const [readable, stale_ledger, abandoned_since] = [Bool("readable"), Bool("stale_ledger"), Bool("abandoned_since")] as [SmtTerm, SmtTerm, SmtTerm];
	const [timely, slow, abandoned, stuck, refused] = Ints("timely slow abandoned stuck refused") as [SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	function classify(readable: SmtValue, stale: SmtValue, refused: SmtValue, stuck: SmtValue, abandoned_since: SmtValue, timely: SmtValue, slow: SmtValue, abandoned: SmtValue) {
		let blocked;
		const outcomes = add(add(timely, slow), abandoned);
		const by_ratio = If(eq(outcomes, 0), 1, If(ge(mul(10, timely), mul(9, outcomes)), 3, If(eq(timely, 0), 0, 2)));
		blocked = Or(Not(readable), stale, ge(refused, 2), gt(stuck, 0), abandoned_since);
		if (MUTATION === "stale-as-fresh") {
			blocked = Or(Not(readable), ge(refused, 2), gt(stuck, 0), abandoned_since);
		}
		if (MUTATION === "timeout-ignored") {
			blocked = Or(Not(readable), stale, ge(refused, 2), abandoned_since);
		}
		return If(blocked, 0, by_ratio);
	}
	const counts = [ge(timely, 0), ge(slow, 0), ge(abandoned, 0), ge(stuck, 0), ge(refused, 0)];
	const state = classify(readable, stale_ledger, refused, stuck, abandoned_since, timely, slow, abandoned);
	checks.push(await prove("an unreadable queue or a stale ledger is down", counts, Implies(Or(Not(readable), stale_ledger), eq(state, 0))));
	checks.push(await prove("a job stuck past the limit (a probe timeout) is down", counts, Implies(gt(stuck, 0), eq(state, 0))));
	checks.push(await prove("healthy means a fresh timely pickup", counts, Implies(eq(state, 3), ge(timely, 1))));
	const more_slow = classify(readable, stale_ledger, refused, stuck, abandoned_since, timely, add(slow, 1), abandoned);
	const more_stuck = classify(readable, stale_ledger, refused, add(stuck, 1), abandoned_since, timely, slow, abandoned);
	const more_refused = classify(readable, stale_ledger, add(refused, 1), stuck, abandoned_since, timely, slow, abandoned);
	checks.push(await prove("worse evidence never improves the state (one more slow pickup, stuck job or refusal)", add(counts, [ge(state, 2)]), And(le(more_slow, state), le(more_stuck, state), le(more_refused, state))));
	checks.push(await prove("no state reaches healthy without a new timely pickup", add(counts, [ne(state, 3)]), And(ne(more_slow, 3), ne(more_stuck, 3), ne(more_refused, 3))));
	const [ledger_minutes, max_conc, running_m] = [Bool("ledger_minutes"), Int("max_conc"), Int("running_m")] as [SmtTerm, SmtTerm, SmtTerm];
	metered = If(And(ledger_minutes, gt(sub(max_conc, running_m), 0)), sub(max_conc, running_m), 0);
	if (MUTATION === "ignore-ledger") {
		metered = If(gt(sub(max_conc, running_m), 0), sub(max_conc, running_m), 0);
	}
	checks.push(await prove("a metered pool has no capacity without included minutes, and never more than maxConcurrency", [ge(max_conc, 1), ge(running_m, 0)], And(Implies(Not(ledger_minutes), eq(metered, 0)), le(metered, max_conc), ge(metered, 0))));
	const [pickup, cold, run_s, depth, slots_c, idle_c] = Ints("pickup cold run_s depth slots_c idle_c") as [SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm, SmtTerm];
	const rounds = div(depth, If(gt(slots_c, 1), slots_c, 1));
	const start_s = add(add(pickup, If(gt(idle_c, 0), 0, cold)), mul(rounds, run_s));
	function estimate(run: SmtValue) {
		if (MUTATION === "ignore-run") {
			return add(add(pickup, If(gt(idle_c, 0), 0, cold)), mul(rounds, run));
		}
		return add(add(add(pickup, If(gt(idle_c, 0), 0, cold)), mul(rounds, run)), run);
	}
	const nonneg = [ge(pickup, 0), ge(cold, 0), ge(run_s, 0), ge(depth, 0), ge(slots_c, 0)];
	checks.push(await prove("an estimate grows with run time", nonneg, gt(estimate(add(run_s, 1)), estimate(run_s))));
	checks.push(await prove("an estimate is at least the start wait plus the run", nonneg, ge(estimate(run_s), add(start_s, run_s))));
	print("SCOPE: integer and real arithmetic; IEEE-754 rounding of u * total is covered by the engine's clamp and the conformance tests, not here");
	exit(checks.every(Boolean) ? 0 : 1);
}
