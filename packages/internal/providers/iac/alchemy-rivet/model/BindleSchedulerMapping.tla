----------------------- MODULE BindleSchedulerMapping -----------------------
EXTENDS Naturals, FiniteSets
VARIABLES registryMatches, graphMatches, scopeMatches, mapped, physical, bound
vars == <<registryMatches, graphMatches, scopeMatches, mapped, physical, bound>>
Init == /\ registryMatches \in BOOLEAN /\ graphMatches \in BOOLEAN /\ scopeMatches \in BOOLEAN
        /\ mapped = FALSE /\ physical = 0 /\ bound = {}
Map == /\ ~mapped /\ registryMatches /\ graphMatches /\ scopeMatches
       /\ mapped' = TRUE /\ physical' = 1 /\ bound' = {"application", "schedule"}
       /\ UNCHANGED <<registryMatches, graphMatches, scopeMatches>>
Spec == Init /\ [][Map]_vars
TypeOK == /\ registryMatches \in BOOLEAN /\ graphMatches \in BOOLEAN /\ scopeMatches \in BOOLEAN
          /\ mapped \in BOOLEAN /\ physical \in 0..1 /\ bound \subseteq {"application", "schedule"}
RegistryAgreement == mapped => registryMatches
GraphAgreement == mapped => graphMatches
ScopeAgreement == mapped => scopeMatches
OnePhysicalResource == mapped => physical = 1
CompleteBindings == mapped => bound = {"application", "schedule"}
WitnessMapped == ~mapped
=============================================================================
