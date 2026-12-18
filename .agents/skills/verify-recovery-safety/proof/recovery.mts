import {
	And,
	Bool,
	Int,
	If,
	Implies,
	Not,
	Or,
	add,
	sub,
	mul,
	div,
	eq,
	ge,
	lt,
	le,
	env,
	exit,
	print,
	Solver,
	sat,
	unsat,
	type Value,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const mutation = env("RECOVERY_MUTATION");
	let failed = false;
	async function verify(label: string, domain: Value, property: Value) {
		const witness = new Solver();
		witness.add(domain);
		if ((await witness.check()) !== sat)
			throw new Error(`No witness for ${label}`);
		const solver = new Solver();
		solver.add(domain, Not(property));
		const answer = await solver.check();
		if (answer === unsat) print(`PASS ${label}`);
		else if (answer === sat) {
			print(`FAIL ${label} ${await solver.model()}`);
			failed = true;
		} else throw new Error(`Unresolved proof ${label}`);
	}
	const revision = Int("revision"),
		old = Int("old"),
		next = add(revision, mutation === "lease" ? 0 : 1);
	await verify("lease", And(ge(old, 1), le(old, revision)), lt(old, next));
	const created = Bool("created"),
		retained = Bool("retained"),
		confirmed = Bool("confirmed");
	const deleted = And(
		retained,
		confirmed,
		mutation === "adopted" ? true : created,
	);
	await verify("adopted", Not(created), Not(deleted));
	const marker = Bool("marker"),
		migrate = Bool("migrate"),
		retry = Bool("retry");
	const first = And(migrate, Not(marker));
	const second = And(
		retry,
		Not(mutation === "migration" ? marker : Or(marker, first)),
	);
	await verify(
		"migration",
		Or(migrate, retry),
		le(add(If(first, 1, 0), If(second, 1, 0)), 1),
	);
	const from = Int("from"),
		to = Int("to"),
		actual = Int("actual"),
		readable = Bool("readable");
	const switchBack = Or(
		eq(actual, from),
		And(eq(actual, to), mutation === "schema" ? true : readable),
	);
	await verify(
		"schema",
		And(Not(eq(from, to)), Not(readable)),
		Implies(switchBack, eq(actual, from)),
	);
	const n = Int("copies"),
		keep = Int("keep"),
		passed = Bool("passed");
	const after = If(
		passed,
		If(lt(n, keep), add(n, 1), keep),
		mutation === "retention" ? sub(keep, 1) : n,
	);
	await verify(
		"retention",
		And(ge(n, 1), ge(keep, 1)),
		And(ge(after, 1), Implies(Not(passed), eq(after, n))),
	);
	for (const scale of [1000000000, 3600000]) {
		const label = `ceil${scale}`;
		const x = Int("product");
		const cost = div(add(x, mutation === label ? 0 : scale - 1), scale);
		await verify(
			label,
			ge(x, 0),
			And(ge(mul(cost, scale), x), lt(mul(sub(cost, 1), scale), x)),
		);
	}
	const active = Bool("active"),
		publish = Bool("publish"),
		failedProbe = Bool("failedProbe");
	const published = Or(active, publish);
	const source = Not(
		mutation === "route" ? And(published, Not(failedProbe)) : published,
	);
	await verify("route", Or(active, publish), Not(source));
	const count = Int("bindings"),
		denied = Int("denied"),
		visited = Int("visited");
	const probe = And(
		eq(visited, count),
		mutation === "reauthorize" ? true : ge(denied, visited),
	);
	await verify(
		"reauthorize",
		And(ge(count, 0), ge(denied, 0), ge(visited, 0), le(visited, count)),
		Implies(probe, ge(denied, count)),
	);
	const epoch = Int("epoch"),
		competing = Int("competing"),
		fence = add(epoch, mutation === "epoch" ? 0 : 1);
	await verify(
		"epoch",
		And(ge(competing, 1), le(competing, epoch)),
		Not(ge(competing, fence)),
	);
	const seq = Int("seq"),
		checkpoint = Int("checkpoint"),
		commit = eq(checkpoint, seq);
	const head = If(commit, add(seq, 1), seq);
	const duplicate =
		mutation === "cas" ? le(checkpoint, head) : eq(checkpoint, head);
	await verify(
		"cas",
		And(ge(seq, 1), ge(checkpoint, 1)),
		le(add(If(commit, 1, 0), If(duplicate, 1, 0)), 1),
	);
	const holders = Int("holders"),
		released = Int("released"),
		request = Bool("request");
	const survivors = sub(holders, released);
	const grant = And(
		request,
		mutation === "exclusive" ? true : eq(survivors, 0),
	);
	const total = add(survivors, If(grant, 1, 0));
	await verify(
		"exclusive",
		And(ge(holders, 0), le(holders, 1), ge(released, 0), le(released, holders)),
		And(
			ge(total, 0),
			le(total, 1),
			Implies(And(request, eq(released, holders)), eq(total, 1)),
		),
	);
	const prior = Int("prior"),
		candidate = Int("candidate"),
		read = Bool("read"),
		interrupted = Bool("interrupted");
	const durable = And(Not(interrupted), mutation === "staged" ? true : read);
	const visible = If(durable, candidate, prior);
	await verify(
		"staged",
		And(ge(prior, 0), lt(prior, candidate)),
		And(
			ge(visible, prior),
			Implies(Or(interrupted, Not(read)), eq(visible, prior)),
		),
	);
	exit(failed ? 1 : 0);
}
