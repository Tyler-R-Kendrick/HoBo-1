----------------------------- MODULE WebSocketSessions -----------------------------
EXTENDS Naturals, FiniteSets
Handles == {"a", "b"}
VARIABLES active, used, subscribed, phase, owner, slot, dispatched, settled, misrouted, badDetach, confirmed
vars == <<active, used, subscribed, phase, owner, slot, dispatched, settled, misrouted, badDetach, confirmed>>
Init == /\ active = "none" /\ used = {} /\ subscribed = {}
        /\ phase = "idle" /\ owner = "none" /\ slot = FALSE
        /\ dispatched = FALSE /\ settled = FALSE /\ misrouted = FALSE /\ badDetach = FALSE /\ confirmed = FALSE
Attach(h) == /\ active = "none" /\ h \notin used
             /\ active' = h /\ used' = used \cup {h}
             /\ UNCHANGED <<subscribed, phase, owner, slot, dispatched, settled, misrouted, badDetach, confirmed>>
Detach(h) == /\ h = active
             /\ badDetach' = (badDetach \/ (h # active))
             /\ active' = "none" /\ subscribed' = subscribed \ {h}
             /\ UNCHANGED <<used, phase, owner, slot, dispatched, settled, misrouted, confirmed>>
Subscribe(h) == /\ h = active /\ subscribed' = subscribed \cup {h}
                /\ UNCHANGED <<active, used, phase, owner, slot, dispatched, settled, misrouted, badDetach, confirmed>>
Start(h) == /\ h = active /\ phase = "idle" /\ ~slot
            /\ phase' = "pending" /\ owner' = h /\ slot' = TRUE
            /\ UNCHANGED <<active, used, subscribed, dispatched, settled, misrouted, badDetach, confirmed>>
Dispatch == /\ phase = "pending" /\ ~dispatched /\ owner = active
            /\ dispatched' = TRUE /\ misrouted' = (misrouted \/ (owner # active))
            /\ UNCHANGED <<active, used, subscribed, phase, owner, slot, settled, badDetach, confirmed>>
ClosedBeforeDispatch == /\ phase = "pending" /\ ~dispatched /\ owner # active
                        /\ phase' = "closed" /\ slot' = FALSE /\ settled' = TRUE
                        /\ UNCHANGED <<active, used, subscribed, owner, dispatched, misrouted, badDetach, confirmed>>
Timeout == /\ phase = "pending" /\ phase' = "unknown"
           /\ UNCHANGED <<active, used, subscribed, owner, slot, dispatched, settled, misrouted, badDetach, confirmed>>
LateAbort == /\ phase = "unknown" /\ slot /\ ~dispatched
             /\ slot' = FALSE /\ settled' = TRUE
             /\ UNCHANGED <<active, used, subscribed, phase, owner, dispatched, misrouted, badDetach, confirmed>>
Confirm == /\ phase = "pending" /\ dispatched /\ confirmed' = TRUE
           /\ UNCHANGED <<active, used, subscribed, phase, owner, slot, dispatched, settled, misrouted, badDetach>>
Settle == /\ slot /\ dispatched /\ phase \in {"pending", "unknown"}
          /\ slot' = FALSE /\ settled' = TRUE
          /\ phase' = IF phase = "pending" /\ confirmed THEN "accepted" ELSE "unknown"
          /\ UNCHANGED <<active, used, subscribed, owner, dispatched, misrouted, badDetach, confirmed>>
Next == (\E h \in Handles: Attach(h) \/ Detach(h) \/ Subscribe(h) \/ Start(h))
        \/ Dispatch \/ ClosedBeforeDispatch \/ Timeout \/ LateAbort \/ Confirm \/ Settle
Spec == Init /\ [][Next]_vars
TypeOK == /\ active \in Handles \cup {"none"} /\ used \subseteq Handles
          /\ subscribed \subseteq Handles /\ phase \in {"idle", "pending", "unknown", "accepted", "closed"}
          /\ owner \in Handles \cup {"none"} /\ slot \in BOOLEAN /\ dispatched \in BOOLEAN
          /\ settled \in BOOLEAN /\ misrouted \in BOOLEAN /\ badDetach \in BOOLEAN /\ confirmed \in BOOLEAN
SubscriptionsScoped == subscribed \subseteq {active}
NoStaleDetach == ~badDetach
NoStaleDispatch == ~misrouted
TimeoutRetainsSlot == phase = "unknown" /\ ~settled => slot
AcceptedAfterDispatch == phase = "accepted" => dispatched /\ settled
AcceptedWithConfirmation == phase = "accepted" => confirmed
WitnessReuse == used # Handles
WitnessTimeout == phase # "unknown"
WitnessAccepted == phase # "accepted"
=============================================================================
