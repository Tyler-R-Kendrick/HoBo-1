---------------------------- MODULE BindleQueueHost ----------------------------
EXTENDS Naturals, FiniteSets
Queues == {"jobs", "audit"}
Verbs == {"enqueue", "dequeue"}
Ops == {"enqueue", "dequeue", "complete", "release", "extend"}
Verb(op) == IF op = "enqueue" THEN "enqueue" ELSE "dequeue"
VARIABLES grants, binding, mapped, active, dispatched, target, disclosed
vars == <<grants, binding, mapped, active, dispatched, target, disclosed>>
Init == /\ grants \in [Queues -> SUBSET Verbs]
        /\ binding \in [Queues -> Queues]
        /\ mapped = FALSE /\ active = TRUE
        /\ dispatched = <<"none", "none">> /\ target = "none" /\ disclosed = FALSE
Map == /\ ~mapped /\ \A q \in Queues: binding[q] = q
       /\ mapped' = TRUE
       /\ UNCHANGED <<grants, binding, active, dispatched, target, disclosed>>
Dispatch(q, op) == /\ mapped /\ active /\ dispatched = <<"none", "none">>
                   /\ Verb(op) \in grants[q]
                   /\ dispatched' = <<q, op>> /\ target' = binding[q]
                   /\ UNCHANGED <<grants, binding, mapped, active, disclosed>>
Revoke == /\ active /\ active' = FALSE
          /\ UNCHANGED <<grants, binding, mapped, dispatched, target, disclosed>>
Disclose == /\ active /\ dispatched # <<"none", "none">> /\ ~disclosed
            /\ disclosed' = TRUE
            /\ UNCHANGED <<grants, binding, mapped, active, dispatched, target>>
Next == Map \/ Revoke \/ Disclose \/ (\E q \in Queues, op \in Ops: Dispatch(q, op))
Spec == Init /\ [][Next]_vars
TypeOK == /\ grants \in [Queues -> SUBSET Verbs] /\ binding \in [Queues -> Queues]
          /\ mapped \in BOOLEAN /\ active \in BOOLEAN /\ disclosed \in BOOLEAN
          /\ dispatched \in (Queues \X Ops) \cup {<<"none", "none">>}
          /\ target \in Queues \cup {"none"}
BoundDispatch == dispatched = <<"none", "none">> \/ target = dispatched[1]
GrantedDispatch == dispatched = <<"none", "none">> \/ Verb(dispatched[2]) \in grants[dispatched[1]]
DisclosureHasDispatch == disclosed => dispatched # <<"none", "none">>
WitnessDispatch == dispatched = <<"none", "none">>
WitnessDisclosure == ~disclosed
=============================================================================
