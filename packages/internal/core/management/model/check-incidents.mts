import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";

const specification = `(set-logic QF_LIA)
(declare-const now Int)
(declare-const at Int)
(declare-const through Int)
(declare-const seq Int)
(declare-const head Int)
(declare-const cursor Int)
(declare-const ordinal Int)
(declare-const retained Int)
(declare-const capacity Int)
(declare-const verified Bool)
(declare-const beforeGrant Int)
(declare-const afterGrant Int)
(define-fun allowed () Bool (and (= beforeGrant 1) (= afterGrant 1)))
(declare-const duplicate Bool)
(declare-const folded Int)
(declare-const checkpoint Int)
(define-fun foldNext () Int (ite duplicate folded (+ folded checkpoint)))
(define-fun canFold () Bool (<= foldNext 100000))
(declare-const checks Int)
(declare-const services Int)
(declare-const digests Int)
(declare-const incoming Int)
(declare-const audit Int)
(declare-const added Int)
(define-fun canTrack () Bool (and (<= services (- 100000 checks)) (<= incoming (- 100000 digests))))
(assert (and (>= folded 0) (<= folded 100000) (> checkpoint 0) (<= checkpoint 100000)
 (>= audit 0) (<= audit checks) (<= checks 100000) (>= added 0) (<= added services)
 (>= digests 0) (<= digests 100000) (>= incoming 0)))
(declare-const sameProject Bool)
(declare-const sameRevision Bool)
(declare-const deployed Bool)
(declare-const complete Bool)
(define-fun visible () Bool (and allowed sameProject (<= seq through)))
(define-fun usable () Bool (and visible verified deployed complete sameRevision (<= at now) (<= (- now at) 60000)))
(define-fun accept () Bool (> ordinal head))
(define-fun countAfter () Int (ite (and accept (< retained capacity)) (+ retained 1) retained))
(define-fun newHead () Int (ite accept ordinal head))
(assert (and (>= retained 0) (<= retained capacity) (> capacity 0)))
(push)
(assert (and usable accept canFold canTrack (> services 0) (> incoming 0) (> added 0)))
(check-sat)
(pop)
(push)
(assert (and usable (or (> seq through) (not allowed) (not sameRevision) (not sameProject) (not complete) (not verified) (> at now) (> (- now at) 60000))))
(check-sat)
(pop)
(push)
(assert (or (< newHead head) (> countAfter capacity) (and (<= ordinal head) (> countAfter retained))))
(check-sat)
(pop)
(push)
(assert (and (> ordinal cursor) (not (= ordinal (+ cursor 1))) (not (> ordinal (+ cursor 1)))))
(check-sat)
(pop)
(push)
(assert (and visible (or (distinct beforeGrant 1) (distinct afterGrant 1))))
(check-sat)
(pop)
(push)
(assert (or (and duplicate (or (not canFold) (distinct foldNext folded)))
 (and canFold (or (> foldNext 100000) (< foldNext folded)
 (and (not duplicate) (distinct foldNext (+ folded checkpoint)))))))
(check-sat)
(pop)
(push)
(assert (and canTrack (or (> (+ checks services) 100000)
 (> (+ digests incoming) 100000) (> (+ audit added) (+ checks services)))))
(check-sat)
(pop)
`;
const faults = [
	["(= beforeGrant 1)", "(> beforeGrant 0)"],
	["(= afterGrant 1)", "(> afterGrant 0)"],
	["(ite duplicate folded (+ folded checkpoint))", "(+ folded checkpoint)"],
	["(<= foldNext 100000)", "true"],
	["(<= services (- 100000 checks))", "true"],
	["(<= incoming (- 100000 digests))", "true"],
	["(and allowed sameProject", "(and true sameProject"],
	["(and allowed sameProject", "(and allowed true"],
	[
		"(and visible verified deployed complete sameRevision",
		"(and visible verified deployed complete true",
	],
	["(<= (- now at) 60000)", "true"],
	["(ite accept ordinal head)", "ordinal"],
	["(and accept (< retained capacity))", "accept"],
	["(not (= ordinal (+ cursor 1)))", "true"],
] as const;
function verdicts(program: string) {
	const result = execFileSync("z3", ["-in"], {
		input: program,
		encoding: "utf8",
		timeout: 30000,
	});
	const [witness, ...proofs] = result.trim().split(/\s+/u);
	assert.equal(witness, "sat");
	assert.equal(proofs.length, 6);
	assert.ok(proofs.every((p) => p === "sat" || p === "unsat"));
	return proofs;
}
assert.ok(verdicts(specification).every((p) => p === "unsat"));
for (const [guard, replacement] of faults) {
	const mutant = specification.replace(guard, replacement);
	assert.notEqual(mutant, specification);
	assert.ok(verdicts(mutant).includes("sat"), guard);
}
console.log(
	"Reachable witness, 6 obligations and",
	faults.length,
	"faults checked",
);
