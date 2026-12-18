--------------------------- MODULE BindleExternalScope ---------------------------
EXTENDS Naturals
CONSTANTS Bound, Other
Names == {Bound, Other}
ApplicationFields == {"external"}
VARIABLES active, quarantined, checking, current, decision, disclosed, bad, reentered, nestedDisclosed
vars == <<active, quarantined, checking, current, decision, disclosed, bad, reentered, nestedDisclosed>>
Init == /\ active = TRUE /\ quarantined = FALSE /\ checking = FALSE
        /\ current = Bound /\ decision = "none"
        /\ disclosed = FALSE /\ bad = FALSE /\ reentered = FALSE /\ nestedDisclosed = FALSE
Begin(n) == /\ active /\ ~quarantined /\ ~checking /\ n = Bound
            /\ checking' = TRUE /\ current' = n /\ decision' = "none"
            /\ UNCHANGED <<active, quarantined, disclosed, bad, reentered, nestedDisclosed>>
Decide(d) == /\ checking /\ decision = "none" /\ d \in {"allow", "deny", "async"}
             /\ decision' = d /\ quarantined' = (quarantined \/ (d = "async"))
             /\ UNCHANGED <<active, checking, current, disclosed, bad, reentered, nestedDisclosed>>
Revoke == /\ active /\ active' = FALSE
          /\ UNCHANGED <<quarantined, checking, current, decision, disclosed, bad, reentered, nestedDisclosed>>
Nested == /\ checking /\ ~reentered /\ reentered' = TRUE
          /\ nestedDisclosed' = FALSE
          /\ UNCHANGED <<active, quarantined, checking, current, decision, disclosed, bad>>
Return == /\ checking /\ active /\ ~quarantined /\ decision = "allow"
          /\ checking' = FALSE /\ disclosed' = TRUE
          /\ bad' = (bad \/ (~active \/ quarantined \/ current # Bound \/ decision # "allow"))
          /\ UNCHANGED <<active, quarantined, current, decision, reentered, nestedDisclosed>>
Deny == /\ checking /\ (decision \in {"deny", "async"} \/ ~active)
        /\ checking' = FALSE
        /\ UNCHANGED <<active, quarantined, current, decision, disclosed, bad, reentered, nestedDisclosed>>
Next == (\E n \in Names: Begin(n)) \/ (\E d \in {"allow", "deny", "async"}: Decide(d)) \/ Revoke \/ Nested \/ Return \/ Deny
Spec == Init /\ [][Next]_vars
TypeOK == /\ active \in BOOLEAN /\ quarantined \in BOOLEAN /\ checking \in BOOLEAN
          /\ current \in Names /\ decision \in {"none", "allow", "deny", "async"}
          /\ disclosed \in BOOLEAN /\ bad \in BOOLEAN /\ reentered \in BOOLEAN /\ nestedDisclosed \in BOOLEAN
HostClaimsConfined == "claims" \notin ApplicationFields
NoInvalidDisclosure == ~bad
NoNestedDisclosure == ~nestedDisclosed
WitnessDisclosure == ~disclosed
WitnessNested == ~reentered
=============================================================================
