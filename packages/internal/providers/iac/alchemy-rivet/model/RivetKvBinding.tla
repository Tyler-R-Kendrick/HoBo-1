------------------------- MODULE RivetKvBinding -------------------------
EXTENDS Naturals
VARIABLES registry, graph, grant, source, authority, phase, physical, dispatched,
          dispatchAuthorized, committed, result, disclosureAuthorized, authoritySlots
vars == <<registry, graph, grant, source, authority, phase, physical, dispatched,
          dispatchAuthorized, committed, result, disclosureAuthorized, authoritySlots>>
Init == /\ registry \in BOOLEAN /\ graph \in BOOLEAN /\ grant \in BOOLEAN
        /\ source \in BOOLEAN /\ authority = TRUE /\ phase = "new"
        /\ physical = 0 /\ dispatched = FALSE /\ dispatchAuthorized = FALSE
        /\ committed = FALSE /\ result = "pending" /\ disclosureAuthorized = FALSE /\ authoritySlots = 0
Valid == registry /\ graph /\ grant /\ source
Map == /\ phase = "new" /\ Valid
       /\ phase' = "mapped" /\ physical' = 1
       /\ UNCHANGED <<registry, graph, grant, source, authority, dispatched,
                      dispatchAuthorized, committed, result, disclosureAuthorized, authoritySlots>>
Reject == /\ phase = "new" /\ ~Valid /\ phase' = "rejected"
          /\ UNCHANGED <<registry, graph, grant, source, authority, physical, dispatched,
                         dispatchAuthorized, committed, result, disclosureAuthorized, authoritySlots>>
Dispatch == /\ phase = "mapped" /\ ~dispatched /\ grant /\ authority
            /\ dispatched' = TRUE /\ dispatchAuthorized' = (grant /\ authority)
            /\ UNCHANGED <<registry, graph, grant, source, authority, phase, physical,
                           committed, result, disclosureAuthorized, authoritySlots>>
Commit == /\ dispatched /\ ~committed /\ result = "pending" /\ committed' = TRUE
          /\ UNCHANGED <<registry, graph, grant, source, authority, phase, physical,
                         dispatched, dispatchAuthorized, result, disclosureAuthorized, authoritySlots>>
Revoke == /\ authority /\ authority' = FALSE
          /\ UNCHANGED <<registry, graph, grant, source, phase, physical, dispatched,
                         dispatchAuthorized, committed, result, disclosureAuthorized, authoritySlots>>
Disclose == /\ committed /\ result = "pending" /\ authority
            /\ result' = "disclosed" /\ disclosureAuthorized' = authority
            /\ UNCHANGED <<registry, graph, grant, source, authority, phase, physical,
                           dispatched, dispatchAuthorized, committed, authoritySlots>>
Unknown == /\ committed /\ result = "pending" /\ ~authority /\ result' = "unknown"
           /\ UNCHANGED <<registry, graph, grant, source, authority, phase, physical,
                          dispatched, dispatchAuthorized, committed, disclosureAuthorized, authoritySlots>>
InvalidAuthority == /\ authoritySlots < 2 /\ authoritySlots' = authoritySlots + 1
                    /\ UNCHANGED <<registry, graph, grant, source, authority, phase, physical,
                                   dispatched, dispatchAuthorized, committed, result, disclosureAuthorized>>
Next == Map \/ Reject \/ Dispatch \/ Commit \/ Revoke \/ Disclose \/ Unknown \/ InvalidAuthority
Spec == Init /\ [][Next]_vars
TypeOK == /\ physical \in 0..1 /\ phase \in {"new", "mapped", "rejected"}
          /\ result \in {"pending", "disclosed", "unknown"}
          /\ registry \in BOOLEAN /\ graph \in BOOLEAN /\ grant \in BOOLEAN
          /\ source \in BOOLEAN /\ authority \in BOOLEAN /\ dispatched \in BOOLEAN
          /\ dispatchAuthorized \in BOOLEAN /\ committed \in BOOLEAN
          /\ disclosureAuthorized \in BOOLEAN /\ authoritySlots \in 0..2
MappingRequiresAttestation == physical = 1 => Valid
DispatchRequiresGrant == dispatched => dispatchAuthorized
DisclosureRequiresAuthority == result = "disclosed" => disclosureAuthorized
OutcomeRequiresCommit == result # "pending" => committed
WitnessQuarantine == authoritySlots # 2
WitnessSuccess == result # "disclosed"
WitnessRevokedCommit == ~(committed /\ result = "unknown")
=============================================================================
