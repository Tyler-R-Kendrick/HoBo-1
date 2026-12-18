-------------------------- MODULE YardQuoteSearch --------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Plans
VARIABLES phase, objective, eligible, price, liability, specificity, complete, fresh, unique, bound,
          durable, policy, chosen
vars == <<phase, objective, eligible, price, liability, specificity, complete, fresh, unique, bound,
          durable, policy, chosen>>
Init == /\ phase = "ready"
        /\ objective \in {"min-cost", "unsupported", "malformed"}
        /\ eligible \in [Plans -> BOOLEAN]
        /\ price \in [Plans -> 0..1]
        /\ liability \in [Plans -> 0..1]
        /\ specificity \in [Plans -> 0..1]
        /\ complete \in BOOLEAN /\ fresh \in BOOLEAN /\ unique \in BOOLEAN
        /\ bound \in BOOLEAN /\ durable \in BOOLEAN /\ policy \in BOOLEAN
        /\ chosen = "none"
Affordable == {p \in Plans : eligible[p] /\ liability[p] = 0}
Minimum(p) == \A q \in Affordable: price[p] <= price[q]
Preferred(p, q) == \/ specificity[p] > specificity[q]
                   \/ /\ specificity[p] = specificity[q] /\ (p = "a" \/ q = "b")
Stable(p) == \A q \in Affordable: price[q] # price[p] \/ Preferred(p, q)
Choose == /\ phase = "ready"
          /\ objective = "min-cost"
          /\ complete /\ fresh /\ unique /\ bound
          /\ Affordable # {}
          /\ \E p \in Affordable: /\ Minimum(p) /\ Stable(p) /\ chosen' = p
          /\ phase' = "selected"
          /\ UNCHANGED <<objective, eligible, price, liability, specificity, complete, fresh, unique,
                         bound, durable, policy>>
EvidenceDrift == /\ phase = "selected"
                 /\ complete' \in {complete, FALSE} /\ fresh' \in {fresh, FALSE}
                 /\ unique' \in {unique, FALSE} /\ bound' \in {bound, FALSE}
                 /\ durable' \in {durable, FALSE} /\ policy' \in {policy, FALSE}
                 /\ UNCHANGED <<phase, objective, eligible, price, liability, specificity, chosen>>
Reserve == /\ phase = "selected"
           /\ complete /\ fresh /\ unique /\ bound /\ durable /\ policy
           /\ phase' = "reserved"
           /\ UNCHANGED <<objective, eligible, price, liability, specificity, complete, fresh, unique,
                          bound, durable, policy, chosen>>
Reject == /\ phase \in {"ready", "selected"} /\ phase' = "rejected"
          /\ UNCHANGED <<objective, eligible, price, liability, specificity, complete, fresh, unique,
                         bound, durable, policy, chosen>>
Spec == Init /\ [][Choose \/ EvidenceDrift \/ Reserve \/ Reject]_vars
TypeOK == /\ phase \in {"ready", "selected", "reserved", "rejected"}
          /\ objective \in {"min-cost", "unsupported", "malformed"}
          /\ eligible \in [Plans -> BOOLEAN] /\ price \in [Plans -> 0..1]
          /\ liability \in [Plans -> 0..1] /\ specificity \in [Plans -> 0..1]
          /\ chosen \in Plans \cup {"none"}
SelectedCheapest == phase \in {"selected", "reserved"} =>
                    chosen \in Affordable /\ Minimum(chosen) /\ Stable(chosen)
SupportedObjective == phase \in {"selected", "reserved"} => objective = "min-cost"
ReservedAuthorized == phase = "reserved" =>
                      complete /\ fresh /\ unique /\ bound /\ durable /\ policy
WitnessMalformedRejected == ~(phase = "rejected" /\ objective = "malformed")
WitnessUnsupportedRejected == ~(phase = "rejected" /\ objective = "unsupported")
WitnessReservation == ~(phase = "reserved")
WitnessExpiredRejected == ~(phase = "rejected" /\ chosen # "none" /\ ~fresh)
WitnessNoAffordable == ~(phase = "rejected" /\ Affordable = {})
WitnessCheaperLessSpecific == ~(phase = "selected" /\ chosen = "b" /\
    Affordable = Plans /\ price["a"] = 1 /\ price["b"] = 0 /\
    specificity["a"] = 1 /\ specificity["b"] = 0)
=============================================================================
