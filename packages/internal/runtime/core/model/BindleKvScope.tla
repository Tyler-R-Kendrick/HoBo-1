----------------------------- MODULE BindleKvScope -----------------------------
EXTENDS FiniteSets
Ops == {"get", "set", "delete"}
VARIABLES grant, active, dispatched, occupied, timedOut, settled, disclosed, outcome, quarantined, witResult
vars == <<grant, active, dispatched, occupied, timedOut, settled, disclosed, outcome, quarantined, witResult>>
Init == /\ grant \in SUBSET Ops /\ active = TRUE
        /\ dispatched = "none" /\ occupied = FALSE /\ timedOut = FALSE
        /\ settled = FALSE /\ disclosed = FALSE /\ outcome = "pending" /\ quarantined = FALSE /\ witResult = "none"
Dispatch(op) == /\ dispatched = "none" /\ ~occupied /\ active /\ op \in grant
                /\ dispatched' = op /\ occupied' = TRUE
                /\ UNCHANGED <<grant, active, timedOut, settled, disclosed, outcome, quarantined, witResult>>
Revoke == /\ active /\ active' = FALSE
          /\ UNCHANGED <<grant, dispatched, occupied, timedOut, settled, disclosed, outcome, quarantined, witResult>>
Timeout == /\ occupied /\ ~timedOut /\ ~quarantined
           /\ timedOut' = TRUE
           /\ outcome' = IF dispatched = "get" THEN "unavailable" ELSE "unknown"
           /\ UNCHANGED <<grant, active, dispatched, occupied, settled, disclosed, quarantined, witResult>>
Fault == /\ occupied /\ ~quarantined /\ ~settled
         /\ quarantined' = TRUE
         /\ outcome' = IF outcome = "pending" THEN IF dispatched = "get" THEN "unavailable" ELSE "unknown" ELSE outcome
         /\ UNCHANGED <<grant, active, dispatched, occupied, timedOut, settled, disclosed, witResult>>
Settle == /\ occupied /\ ~settled /\ ~quarantined
          /\ settled' = TRUE /\ occupied' = FALSE
          /\ disclosed' = active /\ ~timedOut
          /\ outcome' = IF timedOut THEN outcome
                        ELSE IF active THEN "ok"
                        ELSE IF dispatched = "get" THEN "unavailable" ELSE "unknown"
          /\ UNCHANGED <<grant, active, dispatched, timedOut, quarantined, witResult>>
WitUnknown == /\ occupied /\ ~settled /\ ~quarantined /\ active /\ ~timedOut
              /\ dispatched \in {"set", "delete"}
              /\ settled' = TRUE /\ occupied' = FALSE /\ disclosed' = TRUE
              /\ witResult' = "unknown" /\ outcome' = "unknown"
              /\ UNCHANGED <<grant, active, dispatched, timedOut, quarantined>>
WitDenied == /\ occupied /\ ~settled /\ ~quarantined /\ active /\ ~timedOut
             /\ settled' = TRUE /\ occupied' = FALSE /\ disclosed' = TRUE
             /\ witResult' = "denied" /\ outcome' = "forbidden"
             /\ UNCHANGED <<grant, active, dispatched, timedOut, quarantined>>
WitMalformed == /\ occupied /\ ~settled /\ ~quarantined /\ active /\ ~timedOut
                /\ settled' = TRUE /\ occupied' = FALSE /\ disclosed' = TRUE
                /\ witResult' = "malformed"
                /\ outcome' = IF dispatched = "get" THEN "unavailable" ELSE "unknown"
                /\ UNCHANGED <<grant, active, dispatched, timedOut, quarantined>>
Next == Revoke \/ Timeout \/ Fault \/ Settle \/ WitUnknown \/ WitDenied \/ WitMalformed \/ (\E op \in Ops: Dispatch(op))
Spec == Init /\ [][Next]_vars
TypeOK == /\ grant \in SUBSET Ops /\ active \in BOOLEAN
          /\ dispatched \in Ops \cup {"none"}
          /\ occupied \in BOOLEAN /\ timedOut \in BOOLEAN /\ settled \in BOOLEAN
          /\ disclosed \in BOOLEAN /\ quarantined \in BOOLEAN /\ witResult \in {"none", "unknown", "denied", "malformed"}
          /\ outcome \in {"pending", "ok", "unknown", "unavailable", "forbidden"}
OnlyGranted == dispatched = "none" \/ dispatched \in grant
RetainsCapacity == timedOut /\ ~settled => occupied
UncertainMutation == timedOut /\ dispatched \in {"set", "delete"} => outcome = "unknown"
DisclosureAfterDispatch == disclosed => settled /\ dispatched # "none" /\ ~timedOut
QuarantineRetainsCapacity == quarantined => occupied
WitUnknownPreserved == witResult = "unknown" => outcome = "unknown" /\ settled /\ dispatched \in {"set", "delete"}
WitDenialPreserved == witResult = "denied" => outcome = "forbidden"
WitMalformedIsUncertain == witResult = "malformed" =>
  outcome = IF dispatched = "get" THEN "unavailable" ELSE "unknown"
WitnessWitUnknown == witResult # "unknown"
WitnessWitDenied == witResult # "denied"
WitnessWitMalformed == witResult # "malformed"
WitnessTimeout == ~timedOut
WitnessDisclosure == ~disclosed
WitnessQuarantine == ~quarantined
=============================================================================
