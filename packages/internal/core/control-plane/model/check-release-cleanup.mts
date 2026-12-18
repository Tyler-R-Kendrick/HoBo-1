import { proveReleasePolicy } from "./check-release-policy.mts";

proveReleasePolicy(
	`(set-logic QF_LIA)
(declare-const action Int)
(declare-const approved Bool)
(declare-const fenced Bool)
(declare-const removing Bool)
(declare-const withdrawn Bool)
(declare-const active Bool)
(declare-const deploymentRecorded Bool)
(declare-const ready Bool)
(define-fun permitted () Bool (and approved fenced))
(define-fun intent () Bool (and permitted (= action 0)))
(define-fun publish () Bool (and permitted (= action 1) ready (not active) (not deploymentRecorded) (not removing)))
(define-fun unpublish () Bool (and permitted (= action 2) active removing))
(define-fun discard () Bool (and permitted (= action 3) (not active) removing))
(define-fun effect () Bool (or unpublish discard))
(define-fun nextRemoving () Bool (or removing intent))
(define-fun nextWithdrawn () Bool (or withdrawn effect))
(define-fun nextActive () Bool (or publish (and active (not unpublish))))
(define-fun invariant ((stopped Bool) (marked Bool) (live Bool)) Bool
  (=> stopped (and marked (not live))))
(assert (invariant withdrawn removing active))
(push)
(assert (and unpublish (not deploymentRecorded)))
(check-sat)
(pop)
(push)
(assert (not (invariant nextWithdrawn nextRemoving nextActive)))
(check-sat)
(pop)
(push)
(assert (and effect (not removing)))
(check-sat)
(pop)
(push)
(assert (and removing publish))
(check-sat)
(pop)
(assert publish)
(check-sat)
`,
	[
		["(or removing intent)", "intent", 1],
		["active removing))", "active true))", 2],
		["(not active) removing))", "(not active) true))", 2],
		["(not deploymentRecorded) (not removing)", "(not deploymentRecorded)", 3],
	],
);
