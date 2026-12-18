import { proveReleasePolicy } from "./check-release-policy.mts";

proveReleasePolicy(
	`(set-logic QF_LIA)
(declare-const service Int)
(declare-const environment Int)
(declare-const project Int)
(declare-const before Int)
(declare-const source Int)
(declare-const ownerScope Int)
(declare-const approvedScope Int)
(declare-const revision Int)
(declare-const approvedRevision Int)
(declare-const readVersion Int)
(declare-const approvedVersion Int)
(declare-const approvedDigest Int)
(declare-const loadedDigest Int)
(declare-const canApply Bool)
(declare-const destination Int)
(define-fun resolve ((s Int) (e Int) (p Int)) Int (ite (> s 0) s (ite (> e 0) e p)))
(define-fun selected () Int (resolve service environment project))
(define-fun valid ((r Int)) Bool (and canApply (= loadedDigest approvedDigest) (= source approvedScope) (= ownerScope source) (= approvedRevision r) (= readVersion approvedVersion)))
(define-fun write ((scope Int)) Int (ite (and (= scope source) (valid revision)) selected before))
(check-sat)
(push)
(assert (and (valid revision) (valid (+ 1 revision))))
(check-sat)
(pop)
(push)
(assert (and (or (distinct loadedDigest approvedDigest) (distinct source destination) (distinct source ownerScope) (distinct approvedVersion readVersion)) (distinct before (write destination))))
(check-sat)
(pop)
(push)
(assert (or (and (> service 0) (distinct selected service))
 (and (> environment 0) (distinct (resolve 0 environment project) environment))
 (distinct (resolve 0 0 project) project)))
(check-sat)
(pop)
(assert (distinct before (write destination)))
(check-sat)
`,
	[
		["(= loadedDigest approvedDigest)", "true", 2],
		["(= approvedRevision r)", "true", 1],
		["(= ownerScope source)", "true", 2],
		["(ite (> s 0) s", "(ite (> s 0) e", 3],
	],
);
