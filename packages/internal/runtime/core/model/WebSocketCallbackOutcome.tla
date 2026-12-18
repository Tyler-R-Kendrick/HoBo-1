------------------------- MODULE WebSocketCallbackOutcome -------------------------
EXTENDS FiniteSets
VARIABLES state, enabled, current, occupied, dispatched, settled, lateDispatch
vars == <<state, enabled, current, occupied, dispatched, settled, lateDispatch>>
Init == /\ state = "idle" /\ enabled = TRUE /\ current = TRUE
        /\ occupied = FALSE /\ dispatched = FALSE /\ settled = FALSE /\ lateDispatch = FALSE
Begin == /\ state = "idle" /\ enabled /\ current /\ ~occupied
         /\ state' = "pending" /\ occupied' = TRUE
         /\ UNCHANGED <<enabled, current, dispatched, settled, lateDispatch>>
Detach == /\ current /\ current' = FALSE
          /\ UNCHANGED <<state, enabled, occupied, dispatched, settled, lateDispatch>>
Invoke == /\ state = "pending" /\ enabled /\ current /\ ~dispatched
          /\ dispatched' = TRUE /\ lateDispatch' = (lateDispatch \/ ~enabled \/ ~current)
          /\ UNCHANGED <<state, enabled, current, occupied, settled>>
ClosedBeforeInvoke == /\ state = "pending" /\ ~dispatched /\ ~current
                      /\ state' = "closed" /\ occupied' = FALSE /\ settled' = TRUE
                      /\ UNCHANGED <<enabled, current, dispatched, lateDispatch>>
Timeout == /\ state = "pending" /\ state' = "unknown" /\ enabled' = FALSE
           /\ UNCHANGED <<current, occupied, dispatched, settled, lateDispatch>>
AbortBeforeInvoke == /\ state = "unknown" /\ occupied /\ ~dispatched
                     /\ occupied' = FALSE /\ settled' = TRUE
                     /\ UNCHANGED <<state, enabled, current, dispatched, lateDispatch>>
Settle == /\ occupied /\ dispatched /\ state \in {"pending", "unknown"}
          /\ occupied' = FALSE /\ settled' = TRUE
          /\ state' = IF state = "pending" THEN "handled" ELSE "unknown"
          /\ UNCHANGED <<enabled, current, dispatched, lateDispatch>>
Next == Begin \/ Detach \/ Invoke \/ ClosedBeforeInvoke \/ Timeout \/ AbortBeforeInvoke \/ Settle
Spec == Init /\ [][Next]_vars
TypeOK == /\ state \in {"idle", "pending", "closed", "unknown", "handled"}
          /\ enabled \in BOOLEAN /\ current \in BOOLEAN /\ occupied \in BOOLEAN
          /\ dispatched \in BOOLEAN /\ settled \in BOOLEAN /\ lateDispatch \in BOOLEAN
UnknownRetires == state = "unknown" => ~enabled
UnknownRetainsUnsettledWork == state = "unknown" /\ ~settled => occupied
HandledWasDispatched == state = "handled" => dispatched /\ settled
NoLateDispatch == ~lateDispatch
WitnessHandled == state # "handled"
WitnessTimeout == state # "unknown"
WitnessClosed == state # "closed"
=============================================================================
