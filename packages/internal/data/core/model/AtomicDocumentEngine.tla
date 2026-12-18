---------------------- MODULE AtomicDocumentEngine ----------------------
EXTENDS Naturals, Sequences
VARIABLES input, captured, stored, state, dispatched
vars == <<input, captured, stored, state, dispatched>>
Init == /\ input = 1 /\ captured = 0 /\ stored = <<0, 0>>
        /\ state = "idle" /\ dispatched = FALSE
Start == /\ state = "idle" /\ captured' = input /\ state' = "pending"
         /\ UNCHANGED <<input, stored, dispatched>>
ChangeInput == /\ input = 1 /\ input' = 2
               /\ UNCHANGED <<captured, stored, state, dispatched>>
Dispatch == /\ state = "pending" /\ ~dispatched
            /\ stored' = <<captured, captured>> /\ dispatched' = TRUE
            /\ UNCHANGED <<input, captured, state>>
Respond == /\ state = "pending" /\ dispatched /\ state' = "committed"
           /\ UNCHANGED <<input, captured, stored, dispatched>>
LoseResponse == /\ state = "pending" /\ state' = "unknown"
                /\ UNCHANGED <<input, captured, stored, dispatched>>
Next == Start \/ ChangeInput \/ Dispatch \/ Respond \/ LoseResponse
Spec == Init /\ [][Next]_vars
TypeOK == /\ input \in {1, 2} /\ captured \in {0, 1, 2}
          /\ stored \in ({0, 1, 2} \X {0, 1, 2})
          /\ state \in {"idle", "pending", "committed", "unknown"}
          /\ dispatched \in BOOLEAN
AtomicBatch == stored[1] = stored[2]
CapturedBatch == dispatched => stored = <<captured, captured>>
CommittedWasDispatched == state = "committed" => dispatched
WitnessUnknownBefore == ~(state = "unknown" /\ ~dispatched)
WitnessUnknownAfter == ~(state = "unknown" /\ dispatched)
=============================================================================
