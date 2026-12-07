------------------------- MODULE BindleComposedMapping -------------------------
EXTENDS Naturals, FiniteSets
Resources == {"topic", "queue", "data", "kv", "bucket"}
VARIABLES declared, captured, registryMatches, graphMatches, mapped, physical, bound
vars == <<declared, captured, registryMatches, graphMatches, mapped, physical, bound>>
Init == /\ declared \in SUBSET Resources /\ declared # {}
        /\ captured \in SUBSET Resources /\ registryMatches \in BOOLEAN
        /\ graphMatches \in BOOLEAN /\ mapped = FALSE /\ physical = 0 /\ bound = {}
Map == /\ ~mapped /\ declared = captured /\ registryMatches /\ graphMatches
       /\ mapped' = TRUE /\ physical' = 1 /\ bound' = {"application"} \cup captured
       /\ UNCHANGED <<declared, captured, registryMatches, graphMatches>>
Next == Map
Spec == Init /\ [][Next]_vars
TypeOK == /\ declared \subseteq Resources /\ captured \subseteq Resources
          /\ registryMatches \in BOOLEAN /\ graphMatches \in BOOLEAN /\ mapped \in BOOLEAN
          /\ physical \in 0..1 /\ bound \subseteq Resources \cup {"application"}
GrantAgreement == mapped => declared = captured
RegistryAgreement == mapped => registryMatches
GraphAgreement == mapped => graphMatches
OnePhysicalResource == mapped => physical = 1
CompleteBindings == mapped => bound = {"application"} \cup declared
WitnessData == ~(mapped /\ "data" \in bound)
WitnessWithoutTopic == ~(mapped /\ "topic" \notin bound)
WitnessWithoutQueue == ~(mapped /\ "queue" \notin bound)
WitnessWithoutData == ~(mapped /\ "data" \notin bound)
WitnessKv == ~(mapped /\ "kv" \in bound)
WitnessWithoutKv == ~(mapped /\ "kv" \notin bound)
WitnessBucket == ~(mapped /\ "bucket" \in bound)
WitnessWithoutBucket == ~(mapped /\ "bucket" \notin bound)
=============================================================================
