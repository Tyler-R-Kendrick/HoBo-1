import { proveReleasePolicy } from "./check-release-policy.mts";

proveReleasePolicy(
	`(set-logic QF_LIA)
(declare-const deployment Int)
(declare-const subject Int)
(declare-const requester Int)
(declare-const caller Int)
(declare-const current Int)
(declare-const candidate Int)
(declare-const expected Int)
(declare-const allow Bool)
(declare-const web Bool)
(declare-const worker Bool)
(declare-const enable Bool)
(declare-const profile Bool)
(declare-const active_revision Int)
(declare-const managed_revision Int)
(declare-const transfer Bool)
(define-fun owner () Bool (or (= active_revision managed_revision) (and enable transfer)))
(assert (>= current 0))
(assert (> candidate current))
(define-fun successful () Bool (and (= current expected) profile allow owner (or (not enable) (and web worker))))
(define-fun next () Int (ite successful (ite enable candidate 0) current))
(define-fun reads ((token Int)) Bool (and profile allow (> next 0) (= deployment requester) (= subject caller) (= token next)))
(check-sat)
(push)
(assert (and successful (reads current)))
(check-sat)
(pop)
(push)
(assert (and (or (and enable (or (not web) (not worker))) (not owner) (distinct current expected)) (distinct current next)))
(check-sat)
(pop)
(push)
(assert (and (reads candidate) (or (distinct subject caller) (distinct deployment requester) (not enable) (not successful))))
(check-sat)
(pop)
(assert (reads candidate))
(check-sat)
`,
	[
		["(ite enable candidate 0)", "current", 1],
		["(and web worker)", "web", 2],
		["allow owner", "allow true", 2],
		["(= subject caller)", "true", 3],
	],
);
