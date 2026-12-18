------------------------- MODULE JobSubmission -------------------------
EXTENDS Naturals
VARIABLES state, authorized, active, dispatched, providerAccepted, result
vars == <<state, authorized, active, dispatched, providerAccepted, result>>
Init == /\ state = "idle" /\ authorized = TRUE /\ active = TRUE
        /\ dispatched = FALSE /\ providerAccepted = FALSE /\ result = "none"
Dispatch == /\ state = "idle" /\ authorized /\ active
            /\ state' = "pending" /\ dispatched' = TRUE
            /\ UNCHANGED <<authorized, active, providerAccepted, result>>
Reject == /\ state = "idle" /\ state' = "done" /\ result' = "rejected"
          /\ UNCHANGED <<authorized, active, dispatched, providerAccepted>>
AcceptAtProvider == /\ state = "pending" /\ ~providerAccepted
                    /\ providerAccepted' = TRUE
                    /\ UNCHANGED <<state, authorized, active, dispatched, result>>
Acknowledge == /\ state = "pending" /\ providerAccepted /\ authorized /\ active
               /\ state' = "done" /\ result' = "accepted"
               /\ UNCHANGED <<authorized, active, dispatched, providerAccepted>>
Uncertain == /\ state = "pending" /\ state' = "done" /\ result' = "unknown"
             /\ UNCHANGED <<authorized, active, dispatched, providerAccepted>>
Withdraw == /\ authorized /\ authorized' = FALSE
            /\ UNCHANGED <<state, active, dispatched, providerAccepted, result>>
Close == /\ active /\ active' = FALSE
         /\ UNCHANGED <<state, authorized, dispatched, providerAccepted, result>>
Next == Dispatch \/ Reject \/ AcceptAtProvider \/ Acknowledge \/ Uncertain \/ Withdraw \/ Close
Spec == Init /\ [][Next]_vars
TypeOK == /\ state \in {"idle", "pending", "done"}
          /\ authorized \in BOOLEAN /\ active \in BOOLEAN /\ dispatched \in BOOLEAN
          /\ providerAccepted \in BOOLEAN /\ result \in {"none", "accepted", "rejected", "unknown"}
AcceptedMeansProviderAccepted == result = "accepted" => providerAccepted
RejectedBeforeDispatch == result = "rejected" => ~dispatched
UnknownWasDispatched == result = "unknown" => dispatched
WitnessAccepted == result # "accepted"
WitnessRejected == result # "rejected"
WitnessUnknownAccepted == ~(result = "unknown" /\ providerAccepted)
WitnessUnknownNotAccepted == ~(result = "unknown" /\ ~providerAccepted)
=============================================================================
