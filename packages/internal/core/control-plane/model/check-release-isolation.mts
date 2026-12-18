import { proveReleasePolicy } from "./check-release-policy.mts";

proveReleasePolicy(
	`(set-logic QF_LIA)
(declare-const size Int)
(declare-const prepared Int)
(declare-const probed Int)
(declare-const owned Int)
(declare-const action Int)
(declare-const candidate Int)
(declare-const active Int)
(declare-const reviewed Int)
(declare-const lease Int)
(declare-const fence Int)
(define-fun observed () Int (ite (> lease fence) lease fence))
(declare-const durable Bool)
(declare-const approved Bool)
(define-fun invariant ((p Int) (h Int) (a Int)) Bool
(and (<= 0 h) (<= h p) (<= p size) (=> (= a candidate) (= size h))))
(define-fun permitted () Bool (and approved (>= lease fence) (= reviewed active)))
(define-fun ensure () Bool (and permitted (= action 0) (< prepared size) (= prepared probed)))
(define-fun ready () Bool (and permitted (= action 1) (< probed prepared)))
(define-fun publish () Bool (and permitted (= action 2) (= probed size)))
(define-fun stop () Bool (and permitted (= action 3) (= active candidate)))
(define-fun remove () Bool (and permitted (= action 4) (not durable) (= owned candidate) (distinct candidate active)))
(define-fun after () Int (ite publish candidate (ite stop 0 active)))
(assert (> candidate 0))
(assert (> size 0))
(assert (invariant prepared probed active))
(check-sat)
(push)
(assert (not (invariant (ite ensure (+ prepared 1) prepared) (ite ready (+ probed 1) probed) after)))
(check-sat)
(pop)
(push)
(assert (or (< observed fence) (< observed lease) (and remove (or durable (= owned active) (distinct owned candidate))) (and (distinct active after) (or (distinct reviewed active) (< lease fence) (not approved)))))
(check-sat)
(pop)
(push)
(assert (and (= prepared size) (< probed size) (distinct active candidate) (= after candidate)))
(check-sat)
(pop)
(assert (distinct candidate active))
(assert (= after candidate))
(check-sat)
`,
	[
		["(< probed prepared)", "(<= probed prepared)", 1],
		["(ite (> lease fence) lease fence)", "fence", 2],
		[
			"(= owned candidate) (distinct candidate active)",
			"(= owned candidate) true",
			2,
		],
		["(= probed size)", "(= prepared size)", 3],
	],
);
