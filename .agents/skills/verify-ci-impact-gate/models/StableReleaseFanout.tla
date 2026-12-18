-------------------------- MODULE StableReleaseFanout --------------------------
EXTENDS FiniteSets, Naturals
CONSTANTS CheckAllResults, RequirePass, IsolateJournals, CheckCapacity
VARIABLES running, passed, failed, tagged, shared
vars == <<running, passed, failed, tagged, shared>>
Homes == {"first", "second", "third"}
Pending == Homes \ (running \union passed \union failed)

Init ==
    /\ running = {}
    /\ passed = {}
    /\ failed = {}
    /\ tagged = FALSE
    /\ shared \in BOOLEAN

Start(home) ==
    /\ home \in Pending
    /\ ~CheckCapacity \/ Cardinality(running) < 2
    /\ ~IsolateJournals \/ ~shared \/ running = {}
    /\ running' = running \union {home}
    /\ UNCHANGED <<passed, failed, tagged, shared>>

Finish(home) ==
    /\ home \in running
    /\ running' = running \ {home}
    /\ \/ /\ passed' = passed \union {home} /\ UNCHANGED failed
       \/ /\ failed' = failed \union {home} /\ UNCHANGED passed
    /\ UNCHANGED <<tagged, shared>>

Tag ==
    /\ ~tagged
    /\ ~CheckAllResults \/ (passed \union failed) = Homes
    /\ ~RequirePass \/ failed = {}
    /\ tagged' = TRUE
    /\ UNCHANGED <<running, passed, failed, shared>>

Next == (\E home \in Homes : Start(home) \/ Finish(home)) \/ Tag
Spec == Init /\ [][Next]_vars
EveryJournalSettled == tagged => (passed \union failed) = Homes
FailuresPreventTag == tagged => failed = {}
SharedJournalsSerialize == shared => Cardinality(running) <= 1
BoundedFanout == Cardinality(running) <= 2
===============================================================================
