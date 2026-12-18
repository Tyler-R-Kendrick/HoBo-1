-------------------------- MODULE QueueGrantMapping --------------------------
EXTENDS Naturals, Sequences, FiniteSets
Verbs == {"enqueue", "dequeue"}
Ops == {"enqueue", "dequeue", "complete", "release", "extend"}
Declarations == {<<>>, <<"enqueue">>, <<"dequeue">>, <<"enqueue", "dequeue">>, <<"dequeue", "enqueue">>, <<"enqueue", "enqueue">>, <<"dequeue", "dequeue">>}
AsSet(s) == {s[i] : i \in 1..Len(s)}
Unique(s) == Cardinality(AsSet(s)) = Len(s)
Verb(op) == IF op = "enqueue" THEN "enqueue" ELSE "dequeue"
VARIABLES declared, allowed, reported, mapped, dispatched
vars == <<declared, allowed, reported, mapped, dispatched>>
Init == /\ declared \in Declarations /\ allowed \in SUBSET Verbs
        /\ reported = allowed /\ mapped = FALSE /\ dispatched = "none"
Map == /\ ~mapped /\ Unique(declared) /\ AsSet(declared) = allowed
       /\ mapped' = TRUE /\ UNCHANGED <<declared, allowed, reported, dispatched>>
Dispatch(op) == /\ mapped /\ dispatched = "none" /\ op \in Ops /\ Verb(op) \in allowed
                /\ dispatched' = op /\ UNCHANGED <<declared, allowed, reported, mapped>>
Next == Map \/ (\E op \in Ops: Dispatch(op))
Spec == Init /\ [][Next]_vars
TypeOK == /\ declared \in Declarations /\ allowed \in SUBSET Verbs
          /\ reported \in SUBSET Verbs /\ mapped \in BOOLEAN /\ dispatched \in Ops \cup {"none"}
ReportingAgrees == reported = allowed
MappingAgrees == mapped => (Unique(declared) /\ AsSet(declared) = allowed)
DispatchAllowed == dispatched = "none" \/ (mapped /\ Verb(dispatched) \in allowed /\ Verb(dispatched) \in AsSet(declared))
SettlementRequiresDequeue == dispatched \in {"complete", "release", "extend"} => "dequeue" \in allowed
WitnessEnqueue == dispatched # "enqueue"
WitnessSettlement == dispatched \notin {"complete", "release", "extend"}
=============================================================================
