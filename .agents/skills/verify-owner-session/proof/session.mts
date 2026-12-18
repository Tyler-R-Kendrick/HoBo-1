import {
	add,
	And,
	Bool,
	type CheckResult,
	eq,
	ge,
	gt,
	If,
	Int,
	le,
	lt,
	ne,
	Not,
	Or,
	print,
	sat,
	Solver,
	sub,
	unsat,
	type Value,
} from "../../../../scripts/checks/smt.mts";

export default async function sessionProof() {
	async function check(
		label: string,
		expected: CheckResult,
		...terms: Value[]
	) {
		const solver = new Solver();
		solver.add(...terms);
		const result = await solver.check();
		if (result !== expected)
			throw Error(label + " expected " + expected + ", got " + result);
		print(result === unsat ? "Proved" : "Witness", label);
	}

	const limit = Int("limit");
	const attempt = Int("attempt");
	const reading = And(ge(attempt, 1), le(attempt, limit));
	const recoverable = And(Bool("transient"), Not(Bool("cancelled")));
	const rank = sub(limit, attempt);
	const next = add(attempt, 1);
	const retry = And(reading, recoverable, lt(attempt, limit));
	await check("some read can retry", sat, retry);
	await check(
		"a retry stays in budget and strictly decreases a nonnegative rank",
		unsat,
		retry,
		Or(lt(sub(limit, next), 0), ge(sub(limit, next), rank)),
	);
	await check(
		"a budget comparison allowing equality permits one extra read",
		sat,
		reading,
		recoverable,
		le(attempt, limit),
		gt(next, limit),
	);

	const start = Int("startRevision");
	const observed = Int("observedRevision");
	const finish = Int("endRevision");
	const ordered = And(ge(start, 0), le(start, observed), le(observed, finish));
	await check(
		"equal snapshots exclude an intervening monotone revision advance",
		unsat,
		ordered,
		eq(start, finish),
		ne(start, observed),
	);
	await check(
		"without the final fence an advance can escape notice",
		sat,
		ordered,
		ne(start, observed),
	);

	const previous = Int("oldSelection");
	const incoming = Int("newSelection");
	const complete = Int("sync");
	const renamed = Int("rename");
	const crash = Int("crash");
	const writes = And(lt(complete, renamed), ne(previous, incoming));
	const settings = If(ge(crash, renamed), incoming, previous);
	const signIn = If(ge(crash, renamed), incoming, previous);
	const split = If(ge(crash, complete), incoming, previous);
	await check(
		"a single atomic replacement exposes no partial new selection",
		unsat,
		writes,
		Or(ne(settings, signIn), And(eq(settings, incoming), lt(crash, complete))),
	);
	await check(
		"separate replacements can mix settings and a sign-in",
		sat,
		writes,
		ne(split, signIn),
	);

	const paired = Int("pairedAt");
	const lifetime = Int("lifetime");
	const resume = Int("resumeAt");
	const deadline = add(paired, lifetime);
	const resumed = And(
		gt(lifetime, 0),
		ge(resume, paired),
		lt(resume, deadline),
	);
	const remaining = sub(deadline, resume);
	await check(
		"a successful resume cannot increase remaining session time",
		unsat,
		resumed,
		Or(le(remaining, 0), gt(remaining, lifetime)),
	);
	await check(
		"renewing on resume can extend the deadline",
		sat,
		resumed,
		gt(add(resume, lifetime), deadline),
	);

	const first = Int("firstSequence");
	const second = Int("secondSequence");
	const direction = Int("firstDirection");
	const other = Int("secondDirection");
	const nonce = (sequence: Value, bit: Value) =>
		add(add(sequence, sequence), bit);
	const domain = And(
		ge(first, 0),
		ge(second, 0),
		ge(direction, 0),
		le(direction, 1),
		ge(other, 0),
		le(other, 1),
	);
	await check(
		"distinct sequence and direction pairs have different nonce integers",
		unsat,
		domain,
		Or(ne(first, second), ne(direction, other)),
		eq(nonce(first, direction), nonce(second, other)),
	);
	await check(
		"wire nonces fit the unsigned 32-bit suffix",
		unsat,
		domain,
		le(first, 100000),
		gt(nonce(first, direction), 4294967295),
	);
	await check(
		"omitting direction permits nonce reuse under one key",
		sat,
		domain,
		ne(direction, other),
		eq(first, second),
	);
}
