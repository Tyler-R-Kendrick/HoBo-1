-------------------------- MODULE RivetExternalPool --------------------------
EXTENDS Naturals
VARIABLES verified, bound, inventoried, matched, hostStable, active, bad
vars == <<verified, bound, inventoried, matched, hostStable, active, bad>>
Init == /\ verified = FALSE /\ bound = FALSE /\ inventoried = FALSE
        /\ matched = TRUE /\ hostStable = TRUE /\ active = FALSE /\ bad = FALSE
Verify == /\ ~active /\ ~verified /\ verified' = TRUE
          /\ UNCHANGED <<bound, inventoried, matched, hostStable, active, bad>>
Bind == /\ ~active /\ ~bound /\ bound' = TRUE
        /\ UNCHANGED <<verified, inventoried, matched, hostStable, active, bad>>
Inventory == /\ ~active /\ ~inventoried /\ inventoried' = TRUE
             /\ UNCHANGED <<verified, bound, matched, hostStable, active, bad>>
Change == /\ ~active /\ matched /\ matched' = FALSE
          /\ UNCHANGED <<verified, bound, inventoried, hostStable, active, bad>>
HostChange == /\ ~active /\ hostStable /\ hostStable' = FALSE
              /\ UNCHANGED <<verified, bound, inventoried, matched, active, bad>>
Activate == /\ ~active /\ verified /\ bound /\ inventoried /\ matched /\ hostStable
            /\ active' = TRUE
            /\ bad' = (~verified \/ ~bound \/ ~inventoried \/ ~matched \/ ~hostStable)
            /\ UNCHANGED <<verified, bound, inventoried, matched, hostStable>>
Next == Verify \/ Bind \/ Inventory \/ Change \/ HostChange \/ Activate
Spec == Init /\ [][Next]_vars
TypeOK == /\ verified \in BOOLEAN /\ bound \in BOOLEAN /\ inventoried \in BOOLEAN
          /\ matched \in BOOLEAN /\ hostStable \in BOOLEAN /\ active \in BOOLEAN /\ bad \in BOOLEAN
SafeActivation == ~bad
WitnessActivation == ~active
=============================================================================
