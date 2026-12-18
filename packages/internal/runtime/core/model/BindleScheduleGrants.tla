--------------------------- MODULE BindleScheduleGrants ---------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Schedules, Ports
VARIABLES declared, captured, ports, mapped, request, target
vars == <<declared, captured, ports, mapped, request, target>>
DistinctPorts == \A a, b \in captured: a # b => ports[a] # ports[b]
Init == /\ declared \in SUBSET Schedules /\ captured \in SUBSET Schedules
        /\ ports \in [Schedules -> Ports] /\ mapped = FALSE /\ request = "none" /\ target = "none"
Map == /\ ~mapped /\ declared = captured /\ DistinctPorts
       /\ mapped' = TRUE /\ UNCHANGED <<declared, captured, ports, request, target>>
Submit(r) == /\ mapped /\ r \in captured /\ request = "none"
             /\ request' = r /\ target' = ports[r]
             /\ UNCHANGED <<declared, captured, ports, mapped>>
Spec == Init /\ [][Map \/ (\E r \in Schedules: Submit(r))]_vars
TypeOK == /\ declared \subseteq Schedules /\ captured \subseteq Schedules /\ ports \in [Schedules -> Ports]
          /\ mapped \in BOOLEAN /\ request \in Schedules \cup {"none"} /\ target \in Ports \cup {"none"}
GrantAgreement == mapped => declared = captured
NoAliasedPorts == mapped => DistinctPorts
NoUnboundDispatch == request # "none" => request \in declared
CorrectPort == request # "none" => target = ports[request]
WitnessTwoSchedules == ~(mapped /\ Cardinality(declared) = 2)
WitnessDispatch == ~(request # "none")
=============================================================================
