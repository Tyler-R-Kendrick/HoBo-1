-------------------------- MODULE TopicInterfaceOutcome --------------------------
EXTENDS Naturals
VARIABLES previousCommitted, kind, valid, state, authorized, dispatched, committed, result, origin
vars == <<previousCommitted, kind, valid, state, authorized, dispatched, committed, result, origin>>
Init == /\ previousCommitted \in BOOLEAN /\ kind \in {"limits", "mutation"} /\ valid \in BOOLEAN /\ state = "idle"
        /\ authorized = TRUE /\ dispatched = FALSE /\ committed = FALSE
        /\ result = "pending" /\ origin = "none"
Revoke == /\ authorized /\ authorized' = FALSE
          /\ UNCHANGED <<previousCommitted, kind, valid, state, dispatched, committed, result, origin>>
Limits == /\ kind = "limits" /\ state = "idle" /\ state' = "done"
          /\ result' = IF authorized THEN "available" ELSE "unavailable"
          /\ origin' = "host" /\ UNCHANGED <<previousCommitted, kind, valid, authorized, dispatched, committed>>
Invalid == /\ kind = "mutation" /\ ~valid /\ state = "idle" /\ state' = "done"
           /\ result' = "invalid-request" /\ origin' = "input"
           /\ UNCHANGED <<previousCommitted, kind, valid, authorized, dispatched, committed>>
Dispatch == /\ kind = "mutation" /\ valid /\ authorized /\ state = "idle"
            /\ state' = "inflight" /\ dispatched' = TRUE
            /\ UNCHANGED <<previousCommitted, kind, valid, authorized, committed, result, origin>>
Commit == /\ state = "inflight" /\ authorized /\ state' = "done" /\ committed' = TRUE
          /\ result' = "committed" /\ origin' = "provider"
          /\ UNCHANGED <<previousCommitted, kind, valid, authorized, dispatched>>
Lost == /\ state = "inflight" /\ state' = "done" /\ result' = "unknown"
        /\ committed' \in BOOLEAN /\ origin' = "provider"
        /\ UNCHANGED <<previousCommitted, kind, valid, authorized, dispatched>>
Next == Revoke \/ Limits \/ Invalid \/ Dispatch \/ Commit \/ Lost
Spec == Init /\ [][Next]_vars
TypeOK == /\ kind \in {"limits", "mutation"} /\ valid \in BOOLEAN
          /\ state \in {"idle", "inflight", "done"} /\ authorized \in BOOLEAN
          /\ dispatched \in BOOLEAN /\ committed \in BOOLEAN
          /\ result \in {"pending", "available", "unavailable", "invalid-request", "committed", "unknown"}
          /\ origin \in {"none", "host", "input", "provider"}
InputRejectionBeforeDispatch == origin = "input" => ~dispatched /\ ~valid
NoFalseInvalid == committed => result # "invalid-request"
LimitsNoDispatch == kind = "limits" => ~dispatched
UnavailableHasNoLimits == kind = "limits" /\ ~authorized /\ state = "idle" => result # "available"
WitnessUnavailable == result # "unavailable"
WitnessInvalidAfterPriorCommit == ~(result = "invalid-request" /\ previousCommitted)
WitnessUnknownCommitted == ~(result = "unknown" /\ committed)
=============================================================================
