----------------------- MODULE NativeWebSocketLifecycle -----------------------
EXTENDS Naturals
VARIABLES admission, callback, closeCompleted, observed
vars == <<admission, callback, closeCompleted, observed>>
Init == /\ admission = "pending" /\ callback = "none"
        /\ closeCompleted = FALSE /\ observed = FALSE
Admit == /\ admission = "pending" /\ admission' \in {"denied", "attached", "unknown"}
         /\ UNCHANGED <<callback, closeCompleted, observed>>
Dispatch == /\ admission = "attached" /\ callback = "none"
            /\ callback' \in {"handled", "rejected", "unknown"}
            /\ UNCHANGED <<admission, closeCompleted, observed>>
NeedsClose == admission = "unknown" \/ callback \in {"rejected", "unknown"}
Close == /\ NeedsClose /\ ~closeCompleted /\ closeCompleted' = TRUE
         /\ UNCHANGED <<admission, callback, observed>>
Observe == /\ ~observed /\ admission # "pending"
           /\ (admission # "attached" \/ callback # "none")
           /\ (~NeedsClose \/ closeCompleted)
           /\ observed' = TRUE /\ UNCHANGED <<admission, callback, closeCompleted>>
Next == Admit \/ Dispatch \/ Close \/ Observe
Spec == Init /\ [][Next]_vars
TypeOK == /\ admission \in {"pending", "denied", "attached", "unknown"}
          /\ callback \in {"none", "handled", "rejected", "unknown"}
          /\ closeCompleted \in BOOLEAN /\ observed \in BOOLEAN
FailureObservedAfterClose == observed /\ NeedsClose => closeCompleted
SuccessNotClosed == callback = "handled" => ~closeCompleted
WitnessRejected == ~(observed /\ callback = "rejected")
WitnessUnknownAdmission == ~(observed /\ admission = "unknown")
WitnessHandled == ~(observed /\ callback = "handled")
=============================================================================
