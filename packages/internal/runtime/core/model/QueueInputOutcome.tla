---------------------------- MODULE QueueInputOutcome ----------------------------
EXTENDS Naturals
Ops == {"enqueue", "dequeue", "complete", "release", "extend"}
VARIABLES previousCommitted, op, valid, state, dispatched, committed, result, origin
vars == <<previousCommitted, op, valid, state, dispatched, committed, result, origin>>
Init == /\ previousCommitted \in BOOLEAN /\ op \in Ops /\ valid \in BOOLEAN /\ state = "idle"
        /\ dispatched = FALSE /\ committed = FALSE
        /\ result = "pending" /\ origin = "none"
RejectInput == /\ state = "idle" /\ ~valid /\ state' = "done"
               /\ result' = "invalid-request" /\ origin' = "input"
               /\ UNCHANGED <<previousCommitted, op, valid, dispatched, committed>>
Dispatch == /\ state = "idle" /\ valid /\ state' = "inflight" /\ dispatched' = TRUE
            /\ UNCHANGED <<previousCommitted, op, valid, committed, result, origin>>
Commit == /\ state = "inflight" /\ state' = "done" /\ committed' = TRUE
          /\ result' = "committed" /\ origin' = "provider"
          /\ UNCHANGED <<previousCommitted, op, valid, dispatched>>
Lost == /\ state = "inflight" /\ state' = "done" /\ result' = "unknown"
        /\ committed' \in BOOLEAN /\ origin' = "provider"
        /\ UNCHANGED <<previousCommitted, op, valid, dispatched>>
Next == RejectInput \/ Dispatch \/ Commit \/ Lost
Spec == Init /\ [][Next]_vars
TypeOK == /\ op \in Ops /\ valid \in BOOLEAN /\ state \in {"idle", "inflight", "done"}
          /\ dispatched \in BOOLEAN /\ committed \in BOOLEAN
          /\ result \in {"pending", "invalid-request", "committed", "unknown"}
          /\ origin \in {"none", "input", "provider"}
InputRejectionBeforeDispatch == origin = "input" => ~dispatched /\ ~valid
NoDispatchForInvalid == ~valid => ~dispatched
NoFalseInvalid == committed => result # "invalid-request"
WitnessInvalid == result # "invalid-request"
WitnessInvalidAfterPriorCommit == ~(result = "invalid-request" /\ previousCommitted)
WitnessUnknownCommitted == ~(result = "unknown" /\ committed)
=============================================================================
