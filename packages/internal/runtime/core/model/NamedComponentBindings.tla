------------------------- MODULE NamedComponentBindings -------------------------
EXTENDS Naturals, FiniteSets
CONSTANTS Names, Hosts, FirstHost, Job, Queue, Unbound
Kinds == {Job, Queue}
HostKind == [h \in Hosts |-> IF h = FirstHost THEN Job ELSE Queue]
VARIABLES binding, kind, declared, state, live
vars == <<binding, kind, declared, state, live>>
Init == /\ binding \in [Names -> Hosts]
        /\ kind \in [Names -> Kinds]
        /\ declared \in SUBSET (Names \cup {Unbound})
        /\ state = "idle" /\ live = Names
Begin == /\ state = "idle"
         /\ declared = Names
         /\ \A a, b \in Names: a # b => binding[a] # binding[b]
         /\ \A n \in Names: kind[n] = HostKind[binding[n]]
         /\ state' = "started"
         /\ UNCHANGED <<binding, kind, declared, live>>
Retire(n) == /\ state = "started" /\ n \in live
             /\ state' = "retired" /\ live' = {}
             /\ UNCHANGED <<binding, kind, declared>>
Next == Begin \/ (\E n \in Names: Retire(n))
Spec == Init /\ [][Next]_vars
TypeOK == /\ binding \in [Names -> Hosts]
          /\ kind \in [Names -> Kinds]
          /\ declared \subseteq (Names \cup {Unbound})
          /\ state \in {"idle", "started", "retired"}
          /\ live \subseteq Names
EveryImportBound == state # "idle" => declared = Names
DistinctScopes == state # "idle" => \A a, b \in Names: a # b => binding[a] # binding[b]
MatchingKinds == state # "idle" => \A n \in Names: kind[n] = HostKind[binding[n]]
AllHostsRetired == state = "retired" => live = {}
WitnessStarted == state # "started"
WitnessRetired == state # "retired"
=============================================================================
