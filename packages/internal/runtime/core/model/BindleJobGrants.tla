--------------------------- MODULE BindleJobGrants ---------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Jobs, Ports
VARIABLES declared, captured, ports, mapped, request, target
vars == <<declared, captured, ports, mapped, request, target>>
DistinctPorts == \A a, b \in captured: a # b => ports[a] # ports[b]
Init == /\ declared \in SUBSET Jobs /\ captured \in SUBSET Jobs
        /\ ports \in [Jobs -> Ports] /\ mapped = FALSE /\ request = "none" /\ target = "none"
Map == /\ ~mapped /\ declared = captured /\ DistinctPorts
       /\ mapped' = TRUE /\ UNCHANGED <<declared, captured, ports, request, target>>
Submit(r) == /\ mapped /\ r \in captured /\ request = "none"
             /\ request' = r /\ target' = ports[r]
             /\ UNCHANGED <<declared, captured, ports, mapped>>
Spec == Init /\ [][Map \/ (\E r \in Jobs: Submit(r))]_vars
TypeOK == /\ declared \subseteq Jobs /\ captured \subseteq Jobs /\ ports \in [Jobs -> Ports]
          /\ mapped \in BOOLEAN /\ request \in Jobs \cup {"none"} /\ target \in Ports \cup {"none"}
GrantAgreement == mapped => declared = captured
NoAliasedPorts == mapped => DistinctPorts
NoUnboundDispatch == request # "none" => request \in declared
CorrectPort == request # "none" => target = ports[request]
WitnessTwoJobs == ~(mapped /\ Cardinality(declared) = 2)
WitnessDispatch == ~(request # "none")
=============================================================================
