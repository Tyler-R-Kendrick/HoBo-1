------------------------------ MODULE CacheReuse ------------------------------
EXTENDS FiniteSets

CONSTANTS VerifyIdentity, RequireSuccess, UseEligible
VARIABLES taskCache, checkpoints
vars == <<taskCache, checkpoints>>

Units == {"scripts-shard", "workspace-shard",
          "release-integration-shard", "merge-gate-task"}
Shared == Units \ {"merge-gate-task"}
Records == {"missing", "hit", "different-input", "failed", "untrusted", "partial"}

Init ==
  /\ taskCache \in [Units -> Records]
  /\ checkpoints \in Records
Next == UNCHANGED vars
Spec == Init /\ [][Next]_vars

Eligible == {unit \in Units :
               taskCache[unit] = "hit" \/
               (unit \in Shared /\ checkpoints = "hit")}
Usable(record) ==
  record = "hit"
    \/ (~VerifyIdentity /\ record = "different-input")
    \/ (~RequireSuccess /\ record \in {"failed", "partial"})
Reused ==
  IF UseEligible
  THEN {unit \in Units :
          Usable(taskCache[unit]) \/
          (unit \in Shared /\ Usable(checkpoints))}
  ELSE {}

NoUnsafeReuse == Reused \subseteq Eligible
MaximalReuse == Eligible \subseteq Reused
=============================================================================
