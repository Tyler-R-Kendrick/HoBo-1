------------------------- MODULE RivetDocumentBinding -------------------------
EXTENDS Naturals
VARIABLES registry, graph, grant, source, authority, phase, physical, dispatched,
          dispatchAuthorized, committed, result, disclosureAuthorized, authoritySlots,
          expired, dispatchInTime, disclosureInTime, unknownBeforeCommit
vars == <<registry, graph, grant, source, authority, phase, physical, dispatched,
          dispatchAuthorized, committed, result, disclosureAuthorized, authoritySlots,
          expired, dispatchInTime, disclosureInTime, unknownBeforeCommit>>
Init == /\ registry \in BOOLEAN /\ graph \in BOOLEAN /\ grant \in BOOLEAN
        /\ source \in BOOLEAN /\ authority = TRUE /\ phase = "new"
        /\ physical = 0 /\ dispatched = FALSE /\ dispatchAuthorized = FALSE
        /\ committed = FALSE /\ result = "pending" /\ disclosureAuthorized = FALSE
        /\ authoritySlots = 0 /\ expired = FALSE /\ dispatchInTime = FALSE /\ disclosureInTime = FALSE
        /\ unknownBeforeCommit = FALSE
Valid == registry /\ graph /\ grant /\ source
Map == /\ phase = "new" /\ Valid
       /\ phase' = "mapped" /\ physical' = 1
       /\ UNCHANGED <<registry, graph, grant, source, authority, dispatched,
                      dispatchAuthorized, committed, result, disclosureAuthorized, authoritySlots,
                      expired, dispatchInTime, disclosureInTime, unknownBeforeCommit>>
Reject == /\ phase = "new" /\ ~Valid /\ phase' = "rejected"
          /\ UNCHANGED <<registry, graph, grant, source, authority, physical, dispatched,
                         dispatchAuthorized, committed, result, disclosureAuthorized, authoritySlots,
                         expired, dispatchInTime, disclosureInTime, unknownBeforeCommit>>
Dispatch == /\ phase = "mapped" /\ ~dispatched /\ grant /\ authority /\ ~expired
            /\ result = "pending"
            /\ dispatched' = TRUE /\ dispatchAuthorized' = (grant /\ authority)
            /\ dispatchInTime' = ~expired
            /\ UNCHANGED <<registry, graph, grant, source, authority, phase, physical,
                           committed, result, disclosureAuthorized, authoritySlots,
                           expired, disclosureInTime, unknownBeforeCommit>>
Commit == /\ dispatched /\ ~committed /\ result \in {"pending", "unknown"} /\ committed' = TRUE
          /\ UNCHANGED <<registry, graph, grant, source, authority, phase, physical,
                         dispatched, dispatchAuthorized, result, disclosureAuthorized, authoritySlots,
                         expired, dispatchInTime, disclosureInTime, unknownBeforeCommit>>
Revoke == /\ authority /\ authority' = FALSE
          /\ UNCHANGED <<registry, graph, grant, source, phase, physical, dispatched,
                         dispatchAuthorized, committed, result, disclosureAuthorized, authoritySlots,
                         expired, dispatchInTime, disclosureInTime, unknownBeforeCommit>>
Expire == /\ ~expired /\ expired' = TRUE
          /\ UNCHANGED <<registry, graph, grant, source, authority, phase, physical, dispatched,
                         dispatchAuthorized, committed, result, disclosureAuthorized, authoritySlots,
                         dispatchInTime, disclosureInTime, unknownBeforeCommit>>
Disclose == /\ committed /\ result = "pending" /\ authority /\ ~expired
            /\ result' = "disclosed" /\ disclosureAuthorized' = authority /\ disclosureInTime' = ~expired
            /\ UNCHANGED <<registry, graph, grant, source, authority, phase, physical,
                           dispatched, dispatchAuthorized, committed, authoritySlots, expired, dispatchInTime, unknownBeforeCommit>>
Unknown == /\ dispatched /\ result = "pending" /\ result' = "unknown"
           /\ unknownBeforeCommit' = ~committed
           /\ UNCHANGED <<registry, graph, grant, source, authority, phase, physical,
                          dispatched, dispatchAuthorized, committed, disclosureAuthorized, authoritySlots,
                          expired, dispatchInTime, disclosureInTime>>
Unavailable == /\ phase = "mapped" /\ ~dispatched /\ result = "pending" /\ expired
               /\ result' = "unavailable"
               /\ UNCHANGED <<registry, graph, grant, source, authority, phase, physical,
                              dispatched, dispatchAuthorized, committed, disclosureAuthorized, authoritySlots,
                              expired, dispatchInTime, disclosureInTime, unknownBeforeCommit>>
Denied == /\ phase = "mapped" /\ ~dispatched /\ result = "pending" /\ ~authority /\ ~expired
          /\ result' = "denied"
          /\ UNCHANGED <<registry, graph, grant, source, authority, phase, physical,
                         dispatched, dispatchAuthorized, committed, disclosureAuthorized, authoritySlots,
                         expired, dispatchInTime, disclosureInTime, unknownBeforeCommit>>
InvalidAuthority == /\ authoritySlots < 2 /\ authoritySlots' = authoritySlots + 1
                    /\ UNCHANGED <<registry, graph, grant, source, authority, phase, physical,
                                   dispatched, dispatchAuthorized, committed, result, disclosureAuthorized,
                                   expired, dispatchInTime, disclosureInTime, unknownBeforeCommit>>
Next == Map \/ Reject \/ Dispatch \/ Commit \/ Revoke \/ Expire \/ Disclose \/ Unknown \/ Unavailable \/ Denied \/ InvalidAuthority
Spec == Init /\ [][Next]_vars
TypeOK == /\ physical \in 0..1 /\ phase \in {"new", "mapped", "rejected"}
          /\ result \in {"pending", "disclosed", "unknown", "unavailable", "denied"}
          /\ registry \in BOOLEAN /\ graph \in BOOLEAN /\ grant \in BOOLEAN
          /\ source \in BOOLEAN /\ authority \in BOOLEAN /\ dispatched \in BOOLEAN
          /\ dispatchAuthorized \in BOOLEAN /\ committed \in BOOLEAN
          /\ disclosureAuthorized \in BOOLEAN /\ authoritySlots \in 0..2
          /\ expired \in BOOLEAN /\ dispatchInTime \in BOOLEAN /\ disclosureInTime \in BOOLEAN
          /\ unknownBeforeCommit \in BOOLEAN
MappingRequiresAttestation == physical = 1 => Valid
DispatchRequiresGrant == dispatched => dispatchAuthorized
DispatchBeforeDeadline == dispatched => dispatchInTime
DisclosureRequiresAuthority == result = "disclosed" => disclosureAuthorized
DisclosureBeforeDeadline == result = "disclosed" => disclosureInTime
DisclosureRequiresCommit == result = "disclosed" => committed
EffectRequiresDispatch == committed => dispatched
UnknownRequiresDispatch == result = "unknown" => dispatched
UnavailableBeforeDispatch == result = "unavailable" => ~dispatched
DenialBeforeDispatch == result = "denied" => ~dispatched
WitnessQuarantine == authoritySlots # 2
WitnessSuccess == result # "disclosed"
WitnessRevokedCommit == ~(committed /\ ~authority /\ result = "unknown")
WitnessUnavailable == result # "unavailable"
WitnessDenied == result # "denied"
WitnessLateCommit == ~(unknownBeforeCommit /\ committed)
WitnessLostResponse == ~(result = "unknown" /\ authority /\ ~expired)
=============================================================================
