-------------------------- MODULE ObjectWitOutcome --------------------------
EXTENDS Naturals
Ops == {"read", "write", "delete"}
VARIABLES op, state, dispatched, committed, result
vars == <<op, state, dispatched, committed, result>>
Init == /\ op \in Ops /\ state = "idle" /\ dispatched = FALSE
        /\ committed = FALSE /\ result = "pending"
Deny == /\ state = "idle" /\ state' = "done" /\ result' = "denied"
        /\ UNCHANGED <<op, dispatched, committed>>
Dispatch == /\ state = "idle" /\ state' = "inflight" /\ dispatched' = TRUE
            /\ UNCHANGED <<op, committed, result>>
Success == /\ state = "inflight" /\ state' = "done" /\ result' = "ok"
           /\ committed' = (op # "read") /\ UNCHANGED <<op, dispatched>>
Lost == /\ state = "inflight" /\ state' = "done"
        /\ result' = IF op = "read" THEN "unavailable" ELSE "unknown"
        /\ committed' \in IF op = "read" THEN {FALSE} ELSE BOOLEAN
        /\ UNCHANGED <<op, dispatched>>
Next == Deny \/ Dispatch \/ Success \/ Lost
Spec == Init /\ [][Next]_vars
TypeOK == /\ op \in Ops /\ state \in {"idle", "inflight", "done"}
          /\ dispatched \in BOOLEAN /\ committed \in BOOLEAN
          /\ result \in {"pending", "ok", "denied", "unavailable", "unknown"}
DenialBeforeDispatch == result = "denied" => ~dispatched
NoFalseDenial == committed => result \notin {"denied", "unavailable"}
UnknownOnlyMutation == result = "unknown" => op \in {"write", "delete"} /\ dispatched
WitnessUnknownCommitted == ~(result = "unknown" /\ committed)
WitnessReadUnavailable == ~(op = "read" /\ result = "unavailable")
=============================================================================
