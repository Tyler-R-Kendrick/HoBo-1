----------------------- MODULE BindleDocumentGrants -----------------------
EXTENDS Naturals, FiniteSets
Resources == {"records", "audit"}
Verbs == {"read", "write"}
VARIABLES declared, snapshot, binding, selected, mapped, dispatched, target
vars == <<declared, snapshot, binding, selected, mapped, dispatched, target>>
Init == /\ declared \in [Resources -> SUBSET Verbs] /\ snapshot = declared
        /\ binding \in [Resources -> Resources] /\ selected \in SUBSET Resources
        /\ mapped = FALSE /\ dispatched = <<"none", "none">> /\ target = "none"
Map == /\ ~mapped /\ \A r \in selected: binding[r] = r
       /\ mapped' = TRUE
       /\ UNCHANGED <<declared, snapshot, binding, selected, dispatched, target>>
Dispatch(r, op) == /\ mapped /\ dispatched = <<"none", "none">>
                   /\ r \in selected /\ op \in snapshot[r]
                   /\ dispatched' = <<r, op>> /\ target' = binding[r]
                   /\ UNCHANGED <<declared, snapshot, binding, selected, mapped>>
Next == Map \/ (\E r \in Resources, op \in Verbs: Dispatch(r, op))
Spec == Init /\ [][Next]_vars
TypeOK == /\ declared \in [Resources -> SUBSET Verbs] /\ snapshot \in [Resources -> SUBSET Verbs]
          /\ binding \in [Resources -> Resources] /\ selected \in SUBSET Resources /\ mapped \in BOOLEAN
          /\ dispatched \in (Resources \X Verbs) \cup {<<"none", "none">>}
          /\ target \in Resources \cup {"none"}
SnapshotAgrees == snapshot = declared
BoundDispatch == dispatched = <<"none", "none">> \/ target = dispatched[1]
GrantedDispatch == dispatched = <<"none", "none">> \/ (dispatched[1] \in selected /\ dispatched[2] \in declared[dispatched[1]])
WitnessRead == dispatched[2] # "read"
WitnessWrite == dispatched[2] # "write"
=============================================================================
