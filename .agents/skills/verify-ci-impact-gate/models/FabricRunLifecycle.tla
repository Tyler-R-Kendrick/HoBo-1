--------------------------- MODULE FabricRunLifecycle ---------------------------
EXTENDS Naturals, FiniteSets

CONSTANTS RequireUniqueArtifact, RequireGreenSource, RequireBinding,
          RetainPlanOnTimeout, RequireSuccessfulRun, RequireSuccessfulCheckpoint, RequireCompleteRun
VARIABLES source, artifacts, binding, time, lookup, pending, passed, run, receipt, reports
vars == <<source, artifacts, binding, time, lookup, pending, passed, run, receipt, reports>>

Shared == {"scripts", "workspace", "release-integration"}
Required == Shared \cup {"merge-validation", "release-staging-contract"}
APIWait == 1
Deadline == 3

Init ==
  /\ source \in {"success", "failed", "cancelled", "unreadable"}
  /\ artifacts \in IF source = "unreadable" THEN {"unchecked"} ELSE {"unique", "missing", "expired", "duplicate"}
  /\ binding \in IF artifacts \in {"unique", "duplicate"}
                THEN {"matches", "tree", "base", "runtime", "policy", "incomplete"} ELSE {"unchecked"}
  /\ time = 0
  /\ lookup = "waiting"
  /\ pending = Required
  /\ passed = {}
  /\ run = "running"
  /\ receipt = {}
  /\ reports = "none"

Facts == <<source, artifacts, binding>>
Eligible == source = "success" /\ artifacts = "unique" /\ binding = "matches"
Accept == (source = "success" \/ ~RequireGreenSource)
          /\ (artifacts = "unique" \/ (~RequireUniqueArtifact /\ artifacts = "duplicate"))
          /\ (binding = "matches" \/ ~RequireBinding)

LookupResult ==
  /\ run = "running" /\ lookup = "waiting" /\ time < APIWait
  /\ source # "unreadable"
  /\ lookup' = IF Accept THEN "hit" ELSE "miss"
  /\ pending' = IF Accept THEN Required \ Shared ELSE Required
  /\ UNCHANGED <<Facts, time, passed, run, receipt, reports>>

Tick ==
  /\ run = "running" /\ time < Deadline
  /\ time' = time + 1
  /\ IF time' = APIWait /\ lookup = "waiting"
        THEN /\ lookup' = "timeout"
             /\ pending' = IF RetainPlanOnTimeout THEN Required ELSE Required \ Shared
        ELSE UNCHANGED <<lookup, pending>>
  /\ run' = IF time' = Deadline THEN "timeout" ELSE run
  /\ UNCHANGED <<Facts, passed, receipt, reports>>

Pass(check) ==
  /\ run = "running" /\ lookup # "waiting" /\ check \in pending \ passed
  /\ passed' = passed \cup {check}
  /\ UNCHANGED <<Facts, time, lookup, pending, run, receipt, reports>>

Conclude(result) ==
  /\ run = "running"
  /\ result # "success" \/ (lookup # "waiting" /\ (pending \subseteq passed \/ ~RequireCompleteRun))
  /\ run' = result
  /\ UNCHANGED <<Facts, time, lookup, pending, passed, receipt, reports>>

Publish ==
  /\ run # "running" /\ reports = "none"
  /\ reports' = IF run = "success" \/ ~RequireSuccessfulRun THEN "success" ELSE "failure"
  /\ receipt' = IF run = "success" \/ ~RequireSuccessfulCheckpoint THEN Shared \cap passed ELSE {}
  /\ UNCHANGED <<Facts, time, lookup, pending, passed, run>>

Next == LookupResult \/ Tick \/ (\E check \in Required : Pass(check)) \/
        (\E result \in {"success", "failed", "cancelled"} : Conclude(result)) \/ Publish
Spec == Init /\ [][Next]_vars

NoUnsafeReuse == lookup = "hit" => Eligible
UseEveryEligibleResult == lookup = "miss" => ~Eligible
KeepPlanOnUnavailableEvidence == lookup \in {"miss", "timeout"} => pending = Required
KeepMergeValidation == Required \ Shared \subseteq pending
SuccessRequiresCoverage == reports = "success" =>
  Required \subseteq (passed \cup (IF lookup = "hit" /\ Eligible THEN Shared ELSE {}))
NoSuccessAfterFailure == reports = "success" => run = "success"
NoCheckpointAfterFailure == receipt # {} => run = "success" /\ receipt \subseteq (Shared \cap passed)
=============================================================================
