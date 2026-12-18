import type { Term as SmtTerm } from "../../../../scripts/checks/smt.mts";
import {
	And,
	Bool,
	eq,
	Implies,
	ne,
	Not,
	print,
	sat,
	Solver,
	String,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const [first, retry, owner] = ["first", "retry", "owner"].map((name) => String(name)) as [SmtTerm, SmtTerm, SmtTerm];
	const [first_reply, retry_reply] = [String("first_reply"), String("retry_reply")] as [SmtTerm, SmtTerm];
	const [first_effect, retry_effect] = [Bool("first_effect"), Bool("retry_effect")] as [SmtTerm, SmtTerm];
	const current_protocol = Bool("current_protocol");
	async function check(name: string, include_distinct = true, include_store = true, include_reply = true, include_protocol = true, property_name = "unique", expect = unsat) {
		let clauses, property;
		const solver = new Solver();
		if (include_distinct) {
			solver.add(ne(first, retry));
		}
		const requirements = [];
		for (const [token, reply, effect] of [[first, first_reply, first_effect], [retry, retry_reply, retry_effect]] as const) {
			clauses = [];
			if (include_store) {
				clauses.push(eq(owner, token));
			}
			if (include_reply) {
				clauses.push(eq(reply, token));
			}
			if (include_protocol) {
				clauses.push(current_protocol);
			}
			requirements.push(Implies(effect, And(...clauses)));
		}
		solver.add(...requirements);
		if (eq(property_name, "unique")) {
			property = Not(And(first_effect, retry_effect));
		} else if (eq(property_name, "reply")) {
			property = Implies(first_effect, eq(first_reply, first));
		} else {
			property = Implies(first_effect, current_protocol);
		}
		solver.add(Not(property));
		const result = await solver.check();
		if (ne(result, expect)) {
			throw new Error(`${name}: expected ${expect}, got ${result}`);
		}
		print(`${(expect === unsat) ? "Proved" : "Expected counterexample"}: ${name}`);
	}
	await check("distinct attempts cannot both start");
	await check("an effect requires its matching acknowledgement", undefined, undefined, undefined, undefined, "reply");
	await check("an effect requires the current protocol", undefined, undefined, undefined, undefined, "protocol");
	await check("token collision", false, undefined, undefined, undefined, undefined, sat);
	await check("missing stored-token guard", undefined, false, undefined, undefined, undefined, sat);
	await check("missing acknowledgement guard", undefined, undefined, false, undefined, "reply", sat);
	await check("missing protocol guard", undefined, undefined, undefined, false, "protocol", sat);
}
