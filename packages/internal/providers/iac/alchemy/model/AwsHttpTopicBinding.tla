---------------------- MODULE AwsHttpTopicBinding ----------------------
EXTENDS Naturals
VARIABLES table, topic, authorized, active, state, invalidDispatch, invalidDisclosure, outcome
vars == <<table, topic, authorized, active, state, invalidDispatch, invalidDisclosure, outcome>>
Init == /\ table \in {"mapped", "other"} /\ topic \in {"mapped", "other"}
        /\ authorized \in BOOLEAN /\ active = TRUE /\ state = "idle"
        /\ invalidDispatch = FALSE /\ invalidDisclosure = FALSE /\ outcome = "none"
Dispatch == /\ state = "idle" /\ table = "mapped" /\ topic = "mapped" /\ authorized /\ active
            /\ state' = "pending" /\ invalidDispatch' = (table # "mapped" \/ topic # "mapped" \/ ~authorized \/ ~active)
            /\ UNCHANGED <<table, topic, authorized, active, invalidDisclosure, outcome>>
Withdraw == /\ authorized /\ authorized' = FALSE
            /\ UNCHANGED <<table, topic, active, state, invalidDispatch, invalidDisclosure, outcome>>
Close == /\ active /\ active' = FALSE
         /\ UNCHANGED <<table, topic, authorized, state, invalidDispatch, invalidDisclosure, outcome>>
ChangeTable == /\ table = "mapped" /\ table' = "other"
               /\ UNCHANGED <<topic, authorized, active, state, invalidDispatch, invalidDisclosure, outcome>>
ChangeTopic == /\ topic = "mapped" /\ topic' = "other"
                    /\ UNCHANGED <<table, authorized, active, state, invalidDispatch, invalidDisclosure, outcome>>
Accept == /\ state = "pending" /\ table = "mapped" /\ topic = "mapped" /\ authorized /\ active
          /\ state' = "done" /\ outcome' = "committed" /\ invalidDisclosure' = (table # "mapped" \/ topic # "mapped" \/ ~authorized \/ ~active)
          /\ UNCHANGED <<table, topic, authorized, active, invalidDispatch>>
Uncertain == /\ state = "pending" /\ state' = "done" /\ outcome' = "unknown"
             /\ UNCHANGED <<table, topic, authorized, active, invalidDispatch, invalidDisclosure>>
Next == Dispatch \/ Withdraw \/ Close \/ ChangeTable \/ ChangeTopic \/ Accept \/ Uncertain
Spec == Init /\ [][Next]_vars
TypeOK == /\ table \in {"mapped", "other"} /\ topic \in {"mapped", "other"}
          /\ authorized \in BOOLEAN /\ active \in BOOLEAN /\ state \in {"idle", "pending", "done"}
          /\ invalidDispatch \in BOOLEAN /\ invalidDisclosure \in BOOLEAN /\ outcome \in {"none", "committed", "unknown"}
ExactBoundDispatch == ~invalidDispatch
NoDisclosureAfterRevocation == ~invalidDisclosure
WitnessCommitted == outcome # "committed"
WitnessUnknown == outcome # "unknown"
=============================================================================
