import {
	And,
	Bool,
	env,
	eq,
	exit,
	ge,
	Int,
	le,
	lt,
	Not,
	Or,
	print,
	Solver,
	sat,
	sub,
	type Term,
	unsat,
} from "../../../../../scripts/checks/smt.mts";
import { observedAfterDispatch, withinGrant } from "../src/grant-window.ts";
export default async function proof() {
	const snapshot = Int("snapshot");
	const first = Int("first");
	const second = Int("second");
	const expiry = Int("expiry");
	const now = Int("now");
	const approved = Bool("approved");
	const authorized = Bool("authorized");
	const sameRequest = Bool("sameRequest");
	const current = Bool("current");
	const cas = env("REMOVE_CAS") !== "1";
	const observed = Int("observed");
	const window = withinGrant<Term, Term>(
		{ all: And, not: Not, less: lt },
		observed,
		expiry,
		now,
		Bool("revoked"),
	);
	const claim = And(
		approved,
		authorized,
		sameRequest,
		current,
		window,
		ge(observed, 0),
		env("OMIT_AGE") ? true : le(sub(expiry, observed), 300000),
		ge(now, 0),
	);
	const firstStarted = And(claim, eq(snapshot, first));
	const secondStarted = And(claim, cas ? eq(snapshot, second) : true);
	const premise = And(firstStarted, ge(snapshot, 0), lt(first, second));
	const positive = new Solver();
	positive.add(premise);
	if ((await positive.check()) !== sat) throw Error("Claim unreachable");
	const duplicate = new Solver();
	duplicate.add(premise, secondStarted);
	if ((await duplicate.check()) !== unsat) {
		print(`FAIL duplicate claim: ${await duplicate.model()}`);
		exit(1);
	}
	const invalid = new Solver();
	invalid.add(
		firstStarted,
		Or(
			Not(approved),
			Not(authorized),
			Not(current),
			Not(sameRequest),
			le(expiry, now),
			lt(now, observed),
			ge(sub(now, observed), 300000),
		),
	);
	if ((await invalid.check()) !== unsat) {
		print("FAIL stale or invalid claim");
		exit(1);
	}
	const measured = Int("measured");
	const checked = Int("checked");
	const allowedProbe = observedAfterDispatch<Term, Term>(
		{ all: And, not: Not, less: lt },
		env("PRE_DISPATCH") ? observed : now,
		measured,
		checked,
	);
	const witness = new Solver();
	witness.add(premise, allowedProbe, eq(now, measured), eq(measured, checked));
	if ((await witness.check()) !== sat)
		throw Error("Same-millisecond dispatch unreachable");
	const staleProbe = new Solver();
	staleProbe.add(
		firstStarted,
		allowedProbe,
		Or(lt(measured, now), lt(checked, measured)),
	);
	if ((await staleProbe.check()) !== unsat) {
		print("FAIL recovery observation outside dispatch window");
		exit(1);
	}
	print("PASS recovery observation bounded by dispatch and verification");
	print(
		"PASS only one claim per approved snapshot assuming strictly increasing CAS sequence and terminal started status",
	);
}
