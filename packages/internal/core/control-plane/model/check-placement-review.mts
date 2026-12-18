import { execFileSync } from "node:child_process";

const proof = `(set-logic QF_LIA)
(declare-const allocated Int)
(declare-const residual Int)
(declare-const invoice Int)
(declare-const charge Int)
(declare-const duplicate Bool)
(declare-const attributable Bool)
(assert (= invoice (+ allocated residual)))
(define-fun delta () Int (ite duplicate 0 charge))
(define-fun named () Int (+ allocated (ite attributable delta 0)))
(define-fun other () Int (+ residual (ite attributable 0 delta)))
(define-fun updated () Int (+ invoice (ite duplicate 0 charge)))
(declare-const nowClosed Bool)
(declare-const priorClosed Bool)
(declare-const equivalent Bool)
(declare-const verified Bool)
(declare-const optedIn Bool)
(declare-const threshold Int)
(declare-const estimate Int)
(assert (>= threshold 0))
(define-fun publish () Bool (and nowClosed priorClosed equivalent verified))
(define-fun variance () Int (- invoice estimate))
(define-fun alert () Bool (and nowClosed verified optedIn (> (abs variance) threshold)))
(push)
(assert (and publish alert (> threshold 0) (< charge 0) (not duplicate)))
(check-sat)
(pop)
(push)
(assert (or (distinct updated (+ named other)) (and duplicate (or (distinct named allocated) (distinct other residual)))))
(check-sat)
(pop)
(push)
(assert (and publish (or (not nowClosed) (not priorClosed) (not equivalent) (not verified))))
(check-sat)
(pop)
(push)
(assert (distinct alert (and nowClosed verified optedIn (or (> invoice (+ estimate threshold)) (< invoice (- estimate threshold))))))
(check-sat)
(pop)
`;
function check(program: string, expected: string) {
	const actual = execFileSync("z3", ["-in", "-T:15"], {
		encoding: "utf8",
		input: program,
	}).trim();
	if (actual !== expected)
		throw new Error(`Placement review proof failed: ${actual}`);
}
const result = "sat\nunsat\nunsat\nunsat";
check(proof, result);
for (const [before, after, index] of [
	["(ite duplicate 0 charge)", "charge", 1],
	[
		"(and nowClosed priorClosed equivalent verified)",
		"(and nowClosed equivalent verified)",
		2,
	],
	["(> (abs variance) threshold)", "(>= (abs variance) threshold)", 3],
] as const) {
	const changed = result.split("\n");
	changed[index] = "sat";
	check(proof.replace(before, after), changed.join("\n"));
}
console.log(
	"Placement review: conservation and duplicate replay, comparable savings and strict variance threshold verified with three negative controls.",
);
