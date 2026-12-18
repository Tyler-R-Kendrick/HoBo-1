---------------------- MODULE YardQuoteEnumeration ----------------------
EXTENDS Naturals, FiniteSets
CONSTANTS Choices, Limit
VARIABLES phase, first, second, plans
vars == <<phase, first, second, plans>>

Init == /\ phase = "ready"
        /\ first \in SUBSET Choices /\ first # {}
        /\ second \in SUBSET Choices /\ second # {}
        /\ plans = {}
Enumerate == /\ phase = "ready"
             /\ Cardinality(first) * Cardinality(second) <= Limit
             /\ plans' = first \X second /\ phase' = "enumerated"
             /\ UNCHANGED <<first, second>>
Reject == /\ phase = "ready"
          /\ Cardinality(first) * Cardinality(second) > Limit
          /\ phase' = "rejected" /\ UNCHANGED <<first, second, plans>>
Spec == Init /\ [][Enumerate \/ Reject]_vars

TypeOK == /\ phase \in {"ready", "enumerated", "rejected"}
          /\ first \in SUBSET Choices /\ second \in SUBSET Choices
          /\ plans \subseteq Choices \X Choices
Complete == phase = "enumerated" => plans = first \X second
Bounded == phase = "enumerated" => Cardinality(plans) <= Limit
NoFalseRejection == phase = "rejected" => Cardinality(first) * Cardinality(second) > Limit
WitnessEnumeration == ~(phase = "enumerated" /\ Cardinality(plans) = Limit)
WitnessOverflow == ~(phase = "rejected")
=============================================================================
