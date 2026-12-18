---------------------------- MODULE NotificationWitHost ----------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Requests
VARIABLES phase, outcome, effect, authorized
vars == <<phase, outcome, effect, authorized>>
Active == {r \in Requests: phase[r] \in {"pending", "timed-out"}}
Init == /\ phase = [r \in Requests |-> "ready"]
        /\ outcome = [r \in Requests |-> "none"]
        /\ effect = [r \in Requests |-> FALSE] /\ authorized = TRUE
Dispatch(r) == /\ phase[r] = "ready" /\ authorized /\ Cardinality(Active) = 0
               /\ phase' = [phase EXCEPT ![r] = "pending"]
               /\ UNCHANGED <<outcome, effect, authorized>>
Timeout(r) == /\ phase[r] = "pending"
              /\ phase' = [phase EXCEPT ![r] = "timed-out"]
              /\ outcome' = [outcome EXCEPT ![r] = "unknown"]
              /\ UNCHANGED <<effect, authorized>>
Commit(r) == /\ phase[r] \in {"pending", "timed-out"} /\ ~effect[r]
             /\ effect' = [effect EXCEPT ![r] = TRUE]
             /\ UNCHANGED <<phase, outcome, authorized>>
Complete(r) == /\ phase[r] \in {"pending", "timed-out"}
               /\ phase' = [phase EXCEPT ![r] = "settled"]
               /\ outcome' = [outcome EXCEPT ![r] = IF phase[r] = "timed-out" \/ ~authorized
                  THEN "unknown" ELSE IF effect[r] THEN "accepted" ELSE "rejected"]
               /\ UNCHANGED <<effect, authorized>>
Revoke == /\ authorized /\ authorized' = FALSE
          /\ UNCHANGED <<phase, outcome, effect>>
Spec == Init /\ [][(\E r \in Requests: Dispatch(r) \/ Timeout(r) \/ Commit(r) \/ Complete(r)) \/ Revoke]_vars
TypeOK == /\ phase \in [Requests -> {"ready", "pending", "timed-out", "settled"}]
          /\ outcome \in [Requests -> {"none", "accepted", "rejected", "unknown"}]
          /\ effect \in [Requests -> BOOLEAN] /\ authorized \in BOOLEAN
CapacityBound == Cardinality(Active) <= 1
NoFalseSuccess == \A r \in Requests: outcome[r] = "accepted" => effect[r]
NoFalseRejection == \A r \in Requests: outcome[r] = "rejected" => ~effect[r]
TimeoutIsUnknown == \A r \in Requests: phase[r] = "timed-out" => outcome[r] = "unknown"
WitnessLateCommit == ~(\E r \in Requests: phase[r] = "timed-out" /\ effect[r])
WitnessRejected == ~(\E r \in Requests: outcome[r] = "rejected")
WitnessRepeatedDelivery == ~(\E a, b \in Requests: a # b /\ outcome[a] = "unknown" /\ effect[a] /\ effect[b])
WitnessAccepted == ~(\E r \in Requests: outcome[r] = "accepted")
=============================================================================
