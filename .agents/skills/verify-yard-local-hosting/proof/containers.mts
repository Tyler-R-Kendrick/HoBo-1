import {
	And, Bool, Const, DeclareSort, env, eq, exit, Implies, Not, print, sat, Solver, unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const digest = DeclareSort("Digest");
	const approved = Const("approved", digest);
	const policy = Const("policy", digest);
	const handoff = Const("handoff", digest);
	const graph = Const("graph", digest);
	const graphAtPolicy = Const("graphAtPolicy", digest);
	const graphAtHandoff = Const("graphAtHandoff", digest);
	const embedded = Bool("embedded");
	const containers = Bool("containers");
	const bound = Bool("bound");
	const zeroFee = Bool("zeroFee");
	const owner = Bool("owner");
	const admitted = Bool("admitted");
	const resolved = Bool("resolved");
	const mutation = env("HOBO_CONTAINER_POLICY_MUTATION");
	const guards = And(
		Implies(admitted, And(
			mutation === "scope" ? true : And(embedded, containers, bound),
			mutation === "owner" ? true : owner,
			mutation === "fee" ? true : zeroFee,
			mutation === "policy" ? true : eq(policy, approved),
			mutation === "policyGraph" ? true : eq(graphAtPolicy, graph),
		)),
		Implies(resolved, And(
			mutation === "admitted" ? true : admitted,
			mutation === "handoff" ? true : eq(handoff, approved),
			mutation === "handoffGraph" ? true : eq(graphAtHandoff, graph),
		)),
	);
	const witness = new Solver();
	witness.add(guards, resolved);
	if ((await witness.check()) !== sat) throw new Error("No approved placement witness");
	const solver = new Solver();
	solver.add(guards, resolved, Not(And(
		embedded, containers, bound, owner, zeroFee, admitted,
		eq(policy, approved), eq(policy, handoff),
		eq(graph, graphAtPolicy), eq(graphAtPolicy, graphAtHandoff),
	)));
	const result = await solver.check();
	if (result === unsat) {
		print("PASS local OCI handoff preserves the approved graph, plan and zero-fee policy");
		exit(0);
	} else {
		print(`FAIL local OCI handoff: ${result === sat ? await solver.model() : await solver.reasonUnknown()}`);
		exit(1);
	}
}
