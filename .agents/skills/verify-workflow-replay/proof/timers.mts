import type { Value as SmtValue } from "../../../../scripts/checks/smt.mts";
import {
	add,
	And,
	Array,
	ArraySort,
	env,
	eq,
	exit,
	ForAll,
	ge,
	gt,
	Implies,
	Int,
	IntSort,
	le,
	lt,
	ne,
	Not,
	print,
	Select,
	Solver,
	Store,
	sub,
	unsat,
} from "../../../../scripts/checks/smt.mts";

export default async function proof(): Promise<void> {
	const journal = Array("journal", IntSort(), IntSort());
	const requested = Array("requested", IntSort(), IntSort());
	const n = Int("journal_length");
	const m = Int("request_length");
	const cursor = Int("cursor");
	const k = Int("k");
	function prefix(length: SmtValue) {
		return ForAll([k], Implies(And(le(0, k), lt(k, length)), eq(Select(journal, k), Select(requested, k))));
	}
	async function prove(name: string, premises: SmtValue[], conclusion: SmtValue) {
		const solver = new Solver();
		solver.add(...premises, Not(conclusion));
		const result = await solver.check();
		if (result !== unsat) {
			print(`FAIL ${name}: ${result}`);
			if ((`${result}`) === "sat") {
				print(await solver.model());
			}
			exit(1);
		}
		print(`PASS ${name}`);
	}
	await prove("empty prefix", [], prefix(0));
	const comparison = (env("TIMER_PROOF_MUTATION") === "first") ? Select(journal, 0) : Select(journal, cursor);
	await prove("matching next timer extends the prefix", [le(0, cursor), lt(cursor, n), lt(cursor, m), prefix(cursor), eq(comparison, Select(requested, cursor))], prefix(add(cursor, 1)));
	await prove("accepted histories agree at every position", [le(0, cursor), eq(cursor, n), eq(cursor, m), prefix(cursor)], prefix(n));
	await prove("equal histories do not reject the next timer", [le(0, cursor), lt(cursor, n), eq(n, m), prefix(n)], eq(Select(journal, cursor), Select(requested, cursor)));
	const start = Int("start");
	const delay = Int("delay");
	const now = Int("now");
	const deadline = add(start, delay);
	const reached = (env("TIMER_PROOF_MUTATION") === "omit-deadline-check") ? ge(now, start) : ge(now, deadline);
	await prove("a reached deadline implies the full delay elapsed", [le(0, start), le(0, delay), reached], ge(sub(now, start), delay));
	await prove("an unreached deadline has positive remaining time", [lt(now, deadline)], gt(sub(deadline, now), 0));
	const sequence = Int("sequence");
	const maximum = Int("maximum");
	const sequence_guard = (env("WORKFLOW_APPEND_PROOF_MUTATION") === "allow-exhausted") ? le(sequence, maximum) : lt(sequence, maximum);
	await prove("a permitted next sequence stays within its bound", [le(0, sequence), lt(0, maximum), sequence_guard], le(add(sequence, 1), maximum));
	const contexts = Array("contexts", IntSort(), IntSort());
	const left = Int("left");
	const right = Int("right");
	const updated = Store(contexts, right, right);
	const selected = (env("WORKFLOW_PROVENANCE_PROOF_MUTATION") === "shared") ? Select(updated, right) : Select(updated, left);
	await prove("one context cannot overwrite a different context", [ne(left, right), eq(Select(contexts, left), left)], eq(selected, left));
	const tree_history = Array("tree_history", IntSort(), ArraySort(IntSort(), IntSort()));
	const tree_requests = Array("tree_requests", IntSort(), ArraySort(IntSort(), IntSort()));
	const tree_cursors = Array("tree_cursors", IntSort(), IntSort());
	const parent = Int("tree_parent");
	const sibling = Int("tree_sibling");
	const position = Select(tree_cursors, parent);
	function tree_prefix(owner: SmtValue, length: SmtValue) {
		return ForAll([k], Implies(And(le(0, k), lt(k, length)), eq(Select(Select(tree_history, owner), k), Select(Select(tree_requests, owner), k))));
	}
	const compared_parent = (env("WORKFLOW_TREE_PROOF_MUTATION") === "wrong-parent") ? sibling : parent;
	await prove("matching a child extends its parent's prefix", [ne(parent, sibling), le(0, position), tree_prefix(parent, position), eq(Select(Select(tree_history, compared_parent), position), Select(Select(tree_requests, parent), position))], tree_prefix(parent, add(position, 1)));
	const advanced = Store(tree_cursors, parent, add(position, 1));
	await prove("advancing one parent's cursor leaves its sibling unchanged", [ne(parent, sibling)], eq(Select(advanced, sibling), Select(tree_cursors, sibling)));
}
