----------------------------- MODULE BindleKvScope -----------------------------
EXTENDS FiniteSets
Ops == {"get", "set", "delete"}
VARIABLES grant, active, dispatched, occupied, timedOut, settled, disclosed, outcome, quarantined
vars == <<grant, active, dispatched, occupied, timedOut, settled, disclosed, outcome, quarantined>>
Init == /\ grant \in SUBSET Ops /\ active = TRUE
        /\ dispatched = "none" /\ occupied = FALSE /\ timedOut = FALSE
        /\ settled = FALSE /\ disclosed = FALSE /\ outcome = "pending" /\ quarantined = FALSE
Dispatch(op) == /\ dispatched = "none" /\ ~occupied /\ active /\ op \in grant
                /\ dispatched' = op /\ occupied' = TRUE
                /\ UNCHANGED <<grant, active, timedOut, settled, disclosed, outcome, quarantined>>
Revoke == /\ active /\ active' = FALSE
          /\ UNCHANGED <<grant, dispatched, occupied, timedOut, settled, disclosed, outcome, quarantined>>
Timeout == /\ occupied /\ ~timedOut /\ ~quarantined
           /\ timedOut' = TRUE
           /\ outcome' = IF dispatched = "get" THEN "unavailable" ELSE "unknown"
           /\ UNCHANGED <<grant, active, dispatched, occupied, settled, disclosed, quarantined>>
Fault == /\ occupied /\ ~quarantined /\ ~settled
         /\ quarantined' = TRUE
         /\ outcome' = IF outcome = "pending" THEN IF dispatched = "get" THEN "unavailable" ELSE "unknown" ELSE outcome
         /\ UNCHANGED <<grant, active, dispatched, occupied, timedOut, settled, disclosed>>
Settle == /\ occupied /\ ~settled /\ ~quarantined
          /\ settled' = TRUE /\ occupied' = FALSE
          /\ disclosed' = active /\ ~timedOut
          /\ outcome' = IF timedOut THEN outcome
                        ELSE IF active THEN "ok"
                        ELSE IF dispatched = "get" THEN "unavailable" ELSE "unknown"
          /\ UNCHANGED <<grant, active, dispatched, timedOut, quarantined>>
Next == Revoke \/ Timeout \/ Fault \/ Settle \/ (\E op \in Ops: Dispatch(op))
Spec == Init /\ [][Next]_vars
TypeOK == /\ grant \in SUBSET Ops /\ active \in BOOLEAN
          /\ dispatched \in Ops \cup {"none"}
          /\ occupied \in BOOLEAN /\ timedOut \in BOOLEAN /\ settled \in BOOLEAN
          /\ disclosed \in BOOLEAN /\ quarantined \in BOOLEAN
          /\ outcome \in {"pending", "ok", "unknown", "unavailable"}
OnlyGranted == dispatched = "none" \/ dispatched \in grant
RetainsCapacity == timedOut /\ ~settled => occupied
UncertainMutation == timedOut /\ dispatched \in {"set", "delete"} => outcome = "unknown"
DisclosureAfterDispatch == disclosed => settled /\ dispatched # "none" /\ ~timedOut
QuarantineRetainsCapacity == quarantined => occupied
WitnessTimeout == ~timedOut
WitnessDisclosure == ~disclosed
WitnessQuarantine == ~quarantined
=============================================================================
