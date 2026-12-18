---------------------- MODULE BindleMessagingMapping ----------------------
EXTENDS Naturals, FiniteSets
Verbs == {"enqueue", "dequeue"}
VARIABLES declared, actual, registryMatches, graphMatches, mapped, physical, bound
vars == <<declared, actual, registryMatches, graphMatches, mapped, physical, bound>>
Init == /\ declared \in SUBSET Verbs /\ actual \in SUBSET Verbs
        /\ registryMatches \in BOOLEAN /\ graphMatches \in BOOLEAN
        /\ mapped = FALSE /\ physical = 0 /\ bound = {}
Map == /\ ~mapped /\ declared = actual /\ registryMatches /\ graphMatches
       /\ mapped' = TRUE /\ physical' = 1 /\ bound' = {"application", "topic", "queue"}
       /\ UNCHANGED <<declared, actual, registryMatches, graphMatches>>
Next == Map
Spec == Init /\ [][Next]_vars
TypeOK == /\ declared \in SUBSET Verbs /\ actual \in SUBSET Verbs
          /\ registryMatches \in BOOLEAN /\ graphMatches \in BOOLEAN /\ mapped \in BOOLEAN
          /\ physical \in 0..1 /\ bound \subseteq {"application", "topic", "queue"}
GrantAgreement == mapped => declared = actual
RegistryAgreement == mapped => registryMatches
GraphAgreement == mapped => graphMatches
OnePhysicalResource == mapped => physical = 1
CompleteBindings == mapped => bound = {"application", "topic", "queue"}
WitnessMapped == ~mapped
=============================================================================
