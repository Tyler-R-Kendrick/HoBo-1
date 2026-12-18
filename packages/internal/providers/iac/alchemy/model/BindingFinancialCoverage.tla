----------------------- MODULE BindingFinancialCoverage -----------------------
EXTENDS FiniteSets
Bindings == {"a", "b"}
VARIABLES observed, declared, separate, priced, ownerPriced, verified,
          matching, collision, phase, outcome
vars == <<observed, declared, separate, priced, ownerPriced, verified,
          matching, collision, phase, outcome>>
Init == /\ observed \in SUBSET Bindings /\ declared \in SUBSET Bindings
        /\ separate \in SUBSET declared /\ priced \in SUBSET Bindings
        /\ ownerPriced \in BOOLEAN /\ verified \in BOOLEAN
        /\ matching \in BOOLEAN /\ collision \in BOOLEAN
        /\ phase = "pending" /\ outcome = "none"
Assess == /\ phase = "pending"
          /\ phase' = "done"
          /\ outcome' = IF observed # declared \/ ~matching \/ collision
                         THEN "incomplete"
                         ELSE IF ~verified THEN "unverified"
                         ELSE IF ~ownerPriced \/ ~(separate \subseteq priced)
                              THEN "unavailable" ELSE "quoted"
          /\ UNCHANGED <<observed, declared, separate, priced, ownerPriced,
                         verified, matching, collision>>
Next == Assess
Spec == Init /\ [][Next]_vars
TypeOK == /\ observed \subseteq Bindings /\ declared \subseteq Bindings
          /\ separate \subseteq declared /\ priced \subseteq Bindings
          /\ ownerPriced \in BOOLEAN /\ verified \in BOOLEAN
          /\ matching \in BOOLEAN /\ collision \in BOOLEAN
          /\ phase \in {"pending", "done"}
          /\ outcome \in {"none", "incomplete", "unverified", "unavailable", "quoted"}
CompleteCoverage == outcome \in {"unavailable", "quoted"} =>
                    /\ observed = declared /\ matching /\ ~collision /\ verified
QuotedCoverage == outcome = "quoted" => /\ ownerPriced /\ separate \subseteq priced
MissingWitness == ~(phase = "done" /\ outcome = "incomplete" /\ observed # declared)
UnverifiedWitness == ~(phase = "done" /\ outcome = "unverified")
UnavailableWitness == ~(phase = "done" /\ outcome = "unavailable" /\ ~(separate \subseteq priced))
IncludedWitness == ~(phase = "done" /\ outcome = "quoted" /\ observed # {} /\ separate = {})
SeparateWitness == ~(phase = "done" /\ outcome = "quoted" /\ separate # {})
=============================================================================
