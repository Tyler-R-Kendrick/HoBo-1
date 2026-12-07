---------------------------- MODULE BindleKvGrants ----------------------------
EXTENDS FiniteSets
Stores == {"sessions", "catalog"}
Verbs == {"get", "set", "delete"}
VARIABLES edges, declared, captured, mapped
vars == <<edges, declared, captured, mapped>>
Init == /\ edges \in SUBSET Stores
        /\ declared \in [Stores -> SUBSET Verbs]
        /\ captured = [store \in Stores |-> {}]
        /\ mapped = FALSE
Capture == /\ ~mapped
           /\ captured' = [store \in Stores |->
                IF store \in edges THEN declared[store] ELSE {}]
           /\ mapped' = TRUE
           /\ UNCHANGED <<edges, declared>>
Next == Capture
Spec == Init /\ [][Next]_vars
TypeOK == /\ edges \in SUBSET Stores
          /\ declared \in [Stores -> SUBSET Verbs]
          /\ captured \in [Stores -> SUBSET Verbs]
          /\ mapped \in BOOLEAN
NoUndeclaredStore == \A store \in Stores:
    store \notin edges => captured[store] = {}
NoBroadenedGrant == \A store \in Stores:
    captured[store] \subseteq declared[store]
CompleteCapture == mapped => \A store \in edges:
    captured[store] = declared[store]
WitnessCapture == ~mapped
=============================================================================
