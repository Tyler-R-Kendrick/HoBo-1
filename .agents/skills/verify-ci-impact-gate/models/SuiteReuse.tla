----------------------------- MODULE SuiteReuse -----------------------------
CONSTANTS RequirePR, RequireBatch, RequireWhole, RequireEquivalent
VARIABLES pr, batch, scope, target, reused
facts == <<pr, batch, scope, target>>
vars == <<facts, reused>>

Init ==
  /\ pr \in BOOLEAN
  /\ batch \in {"passed", "failed", "missing", "prior"}
  /\ scope \in {"whole", "subset", "slice", "absent"}
  /\ target \in {"sameTest", "sameUnit", "browser", "hook", "otherCommand", "integration"}
  /\ reused = FALSE

Reuse ==
  /\ ~RequirePR \/ pr
  /\ ~RequireBatch \/ batch = "passed"
  /\ ~RequireWhole \/ scope = "whole"
  /\ ~RequireEquivalent \/ target \in {"sameTest", "sameUnit"}
  /\ reused' = TRUE
  /\ UNCHANGED facts

Spec == Init /\ [][Reuse \/ UNCHANGED vars]_vars
CurrentPullRequest == reused => pr
SuccessfulBatch == reused => batch = "passed"
CompleteSuite == reused => scope = "whole"
PreserveOtherChecks == reused => target \notin {"browser", "hook", "otherCommand", "integration"}
=============================================================================
