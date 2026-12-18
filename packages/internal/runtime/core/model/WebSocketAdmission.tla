---------------------------- MODULE WebSocketAdmission ----------------------------
EXTENDS FiniteSets
Handles == {"a", "b"}
VARIABLES reserved, active, used, badRelease, badActivate, failed
vars == <<reserved, active, used, badRelease, badActivate, failed>>
Init == /\ reserved = "none" /\ active = "none" /\ used = {}
        /\ badRelease = FALSE /\ badActivate = FALSE /\ failed = FALSE
Reserve(h) == /\ reserved = "none" /\ active = "none" /\ h \notin used
              /\ reserved' = h /\ used' = used \cup {h}
              /\ UNCHANGED <<active, badRelease, badActivate, failed>>
Activate(h) == /\ h = reserved
               /\ badActivate' = (badActivate \/ h # reserved)
               /\ active' = h /\ reserved' = "none"
               /\ UNCHANGED <<used, badRelease, failed>>
Release(h) == /\ h = reserved
              /\ badRelease' = (badRelease \/ h # reserved)
              /\ reserved' = "none"
              /\ UNCHANGED <<active, used, badActivate, failed>>
UpgradeFailed == /\ reserved # "none" /\ reserved' = "none" /\ failed' = TRUE
                 /\ UNCHANGED <<active, used, badRelease, badActivate>>
Close(h) == /\ h = active /\ active' = "none"
            /\ UNCHANGED <<reserved, used, badRelease, badActivate, failed>>
Next == (\E h \in Handles: Reserve(h) \/ Activate(h) \/ Release(h) \/ Close(h)) \/ UpgradeFailed
Spec == Init /\ [][Next]_vars
TypeOK == /\ reserved \in Handles \cup {"none"} /\ active \in Handles \cup {"none"}
          /\ used \subseteq Handles /\ badRelease \in BOOLEAN /\ badActivate \in BOOLEAN /\ failed \in BOOLEAN
Capacity == active = "none" \/ reserved = "none"
NoStaleRelease == ~badRelease
NoStaleActivation == ~badActivate
WitnessAdmission == active = "none"
WitnessFailure == ~failed
WitnessReuse == used # Handles
=============================================================================
