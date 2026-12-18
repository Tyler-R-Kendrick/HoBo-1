-------------------------- MODULE QuotedCatalog --------------------------
EXTENDS Naturals
VARIABLES phase, catalog, authority, quote, attested, bound, affordable, disclosure
vars == <<phase, catalog, authority, quote, attested, bound, affordable, disclosure>>
Init == /\ phase = "ready"
        /\ catalog \in {"unknown", "incomplete", "priced"}
        /\ authority \in BOOLEAN /\ quote \in BOOLEAN /\ attested \in BOOLEAN
        /\ bound \in BOOLEAN /\ affordable \in BOOLEAN
        /\ disclosure = "none"
Select == /\ phase = "ready" /\ authority /\ quote /\ attested /\ bound /\ affordable
          /\ phase' = "selected" /\ disclosure' = IF catalog = "incomplete" THEN "unknown" ELSE catalog
          /\ UNCHANGED <<catalog, authority, quote, attested, bound, affordable>>
Reject == /\ phase = "ready" /\ phase' = "rejected"
          /\ UNCHANGED <<catalog, authority, quote, attested, bound, affordable, disclosure>>
Spec == Init /\ [][Select \/ Reject]_vars
TypeOK == /\ phase \in {"ready", "selected", "rejected"}
          /\ catalog \in {"unknown", "incomplete", "priced"} /\ disclosure \in {"none", "unknown", "priced"}
          /\ authority \in BOOLEAN /\ quote \in BOOLEAN /\ attested \in BOOLEAN
          /\ bound \in BOOLEAN /\ affordable \in BOOLEAN
SelectedAttested == phase = "selected" => authority /\ quote /\ attested
SelectedBound == phase = "selected" => bound
SelectedAffordable == phase = "selected" => affordable
UnknownDisclosed == phase = "selected" /\ catalog \in {"unknown", "incomplete"} => disclosure = "unknown"
WitnessUnknownSelected == ~(phase = "selected" /\ catalog = "unknown")
WitnessUnknownRejected == ~(phase = "rejected" /\ catalog = "unknown")
WitnessPricedSelected == ~(phase = "selected" /\ catalog = "priced")
WitnessIncompleteSelected == ~(phase = "selected" /\ catalog = "incomplete")
=============================================================================
