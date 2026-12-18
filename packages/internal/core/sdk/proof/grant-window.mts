import {
	And,
	Bool,
	env,
	exit,
	ge,
	Int,
	lt,
	Not,
	Or,
	print,
	Solver,
	sat,
	type Term,
	unsat,
} from "../../../../../scripts/checks/smt.mts";
import { withinGrant } from "../src/grant-window.ts";

export default async function proof() {
	const issued = Int("issued");
	const expires = Int("expires");
	const at = Int("at");
	const revoked = Bool("revoked");
	const admitted = withinGrant<Term, Term>(
		{ all: And, not: Not, less: lt },
		issued,
		expires,
		at,
		env("OMIT_REVOKE") ? Bool("unused") : revoked,
	);
	const bad = Or(lt(at, issued), ge(at, expires), revoked);
	const positive = new Solver();
	positive.add(admitted);
	if ((await positive.check()) !== sat) throw Error("No valid grant exists");
	const query = new Solver();
	query.add(admitted, bad);
	if ((await query.check()) !== unsat) {
		print(`FAIL revoked or expired grant: ${await query.model()}`);
		exit(1);
	}
	const complete = new Solver();
	complete.add(Not(admitted), Not(bad));
	if ((await complete.check()) !== unsat)
		throw Error("A live grant was refused");
	print(
		"PASS shared grant predicate exactly characterizes the half-open interval without revocation for all integer times",
	);
}
