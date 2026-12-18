------------------------- MODULE RivetMessagingBudget -------------------------
EXTENDS Naturals
VARIABLES registry, grants, graph, supplied, covered, policy, mode, phase, physical, admission
vars == <<registry, grants, graph, supplied, covered, policy, mode, phase, physical, admission>>
Init == /\ registry \in BOOLEAN /\ grants \in BOOLEAN /\ graph \in BOOLEAN
        /\ supplied \in BOOLEAN /\ covered \in BOOLEAN /\ policy \in BOOLEAN
        /\ mode \in {"budget", "unpriced"} /\ phase = "new"
        /\ physical = 0 /\ admission = "none"
Valid == registry /\ grants /\ graph
Map == /\ phase = "new" /\ Valid
       /\ phase' = "mapped" /\ physical' = 1
       /\ UNCHANGED <<registry, grants, graph, supplied, covered, policy, mode, admission>>
RejectMapping == /\ phase = "new" /\ ~Valid /\ phase' = "rejected"
                 /\ UNCHANGED <<registry, grants, graph, supplied, covered, policy, mode, physical, admission>>
AdmitBudget == /\ phase = "mapped" /\ mode = "budget" /\ supplied /\ covered
               /\ phase' = "admitted" /\ admission' = "budget"
               /\ UNCHANGED <<registry, grants, graph, supplied, covered, policy, mode, physical>>
AdmitUnpriced == /\ phase = "mapped" /\ mode = "unpriced" /\ ~supplied /\ policy
                 /\ phase' = "admitted" /\ admission' = "unpriced"
                 /\ UNCHANGED <<registry, grants, graph, supplied, covered, policy, mode, physical>>
RejectAdmission == /\ phase = "mapped"
                   /\ ((mode = "budget" /\ (~supplied \/ ~covered))
                       \/ (mode = "unpriced" /\ (supplied \/ ~policy)))
                   /\ phase' = "rejected"
                   /\ UNCHANGED <<registry, grants, graph, supplied, covered, policy, mode, physical, admission>>
Next == Map \/ RejectMapping \/ AdmitBudget \/ AdmitUnpriced \/ RejectAdmission
Spec == Init /\ [][Next]_vars
TypeOK == /\ registry \in BOOLEAN /\ grants \in BOOLEAN /\ graph \in BOOLEAN
          /\ supplied \in BOOLEAN /\ covered \in BOOLEAN /\ policy \in BOOLEAN
          /\ mode \in {"budget", "unpriced"}
          /\ phase \in {"new", "mapped", "admitted", "rejected"}
          /\ physical \in 0..1 /\ admission \in {"none", "budget", "unpriced"}
MappingRequiresAttestation == physical = 1 => Valid
OneAccountedResource == admission # "none" => physical = 1
BudgetRequiresCompleteModel == admission = "budget" => supplied /\ covered
UnpricedRequiresPolicyAndNoModel == admission = "unpriced" => policy /\ ~supplied
NoIncompleteFallback == supplied /\ ~covered => admission # "unpriced"
WitnessBudget == admission # "budget"
WitnessUnpriced == admission # "unpriced"
WitnessIncompleteRejection == ~(phase = "rejected" /\ Valid /\ supplied /\ ~covered /\ mode = "unpriced")
=============================================================================
