---------------------------- MODULE RunnerParity ----------------------------
EXTENDS FiniteSets

CONSTANTS BindTree, BindBase, RequireFrozen, RequireBuild, RequireOwners,
          RequirePromotion, RequireWide, ManualOnly, RejectFailure
VARIABLES event, wide, missing, failed, phase, accepted, launched
vars == <<event, wide, missing, failed, phase, accepted, launched>>

Inputs == {"tree", "base", "frozen", "build", "owners", "promotion", "queueWide"}
Required == {i \in Inputs :
    CASE i = "tree" -> BindTree
      [] i = "base" -> BindBase
      [] i = "frozen" -> RequireFrozen
      [] i = "build" -> RequireBuild
      [] i = "owners" -> RequireOwners
      [] i = "promotion" -> RequirePromotion
      [] OTHER -> wide /\ RequireWide}

Init ==
  /\ event \in {"pull_request", "merge_group", "push", "schedule", "workflow_dispatch"}
  /\ wide \in BOOLEAN
  /\ missing \in SUBSET Inputs
  /\ failed \in BOOLEAN
  /\ phase = "review"
  /\ accepted = FALSE
  /\ launched = FALSE

Review ==
  /\ phase = "review"
  /\ accepted' = (missing \cap Required = {} /\ (~RejectFailure \/ ~failed))
  /\ phase' = "reviewed"
  /\ UNCHANGED <<event, wide, missing, failed, launched>>

Change(i) ==
  /\ phase = "reviewed"
  /\ i \in {"tree", "base"}
  /\ missing' = missing \cup {i}
  /\ accepted' = (accepted /\ i \notin Required)
  /\ UNCHANGED <<event, wide, failed, phase, launched>>

Dispatch ==
  /\ phase = "reviewed"
  /\ launched' = (~ManualOnly \/ event = "workflow_dispatch")
  /\ phase' = "done"
  /\ UNCHANGED <<event, wide, missing, failed, accepted>>

Next == Review \/ (\E i \in {"tree", "base"} : Change(i)) \/ Dispatch \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars

SameTree == accepted => "tree" \notin missing
SameBase == accepted => "base" \notin missing
FrozenInstall == accepted => "frozen" \notin missing
CleanOutputs == accepted => "build" \notin missing
OwnerCoverage == accepted => "owners" \notin missing
FullDiff == accepted => "promotion" \notin missing
WideCoverage == accepted /\ wide => "queueWide" \notin missing
NoKnownFailure == accepted => ~failed
ManualProof == phase = "done" => (launched = (event = "workflow_dispatch"))
Complete == phase # "review" /\ ~failed /\ (missing = {} \/ (~wide /\ missing = {"queueWide"})) => accepted
=============================================================================
