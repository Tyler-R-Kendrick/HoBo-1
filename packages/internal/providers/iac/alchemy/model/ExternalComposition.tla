------------------------ MODULE ExternalComposition ------------------------
EXTENDS Naturals, FiniteSets
Names == {"a", "b", "c"}
Types == {"x", "y"}
Slots == 1..2
VARIABLES names, types, trusted, verified, requested, phase, outcome, selected
vars == <<names, types, trusted, verified, requested, phase, outcome, selected>>
Init == /\ names \in [Slots -> Names] /\ types \in [Slots -> Types]
        /\ trusted \in [Slots -> BOOLEAN] /\ verified \in [Slots -> BOOLEAN]
        /\ requested \in Names /\ phase = "initial" /\ outcome = "none" /\ selected = 0
Config == /\ phase = "initial"
          /\ IF names[1] # names[2] /\ types[1] # types[2] /\ trusted[1] /\ trusted[2]
                THEN /\ phase' = "configured" /\ outcome' = "none"
                ELSE /\ phase' = "done" /\ outcome' = "invalid"
          /\ UNCHANGED <<names, types, trusted, verified, requested, selected>>
Dispatch == /\ phase = "configured"
            /\ LET matches == {i \in Slots : names[i] = requested} IN
                 IF matches = {}
                   THEN /\ phase' = "done" /\ outcome' = "missing" /\ selected' = 0
                   ELSE LET index == CHOOSE i \in matches : TRUE IN
                          /\ phase' = "done" /\ selected' = index
                          /\ outcome' = IF verified[index] THEN "mapped" ELSE "unverified"
            /\ UNCHANGED <<names, types, trusted, verified, requested>>
Next == Config \/ Dispatch
Spec == Init /\ [][Next]_vars
TypeOK == /\ names \in [Slots -> Names] /\ types \in [Slots -> Types]
          /\ trusted \in [Slots -> BOOLEAN] /\ verified \in [Slots -> BOOLEAN]
          /\ requested \in Names /\ phase \in {"initial", "configured", "done"}
          /\ outcome \in {"none", "invalid", "missing", "unverified", "mapped"}
          /\ selected \in Slots \cup {0}
ConfigSafe == phase = "configured" \/ outcome \in {"mapped", "missing", "unverified"}
              => /\ names[1] # names[2] /\ types[1] # types[2] /\ trusted[1] /\ trusted[2]
DispatchSafe == outcome = "mapped" => /\ selected \in Slots /\ names[selected] = requested /\ verified[selected]
MappedWitness == ~(outcome = "mapped")
MissingWitness == ~(outcome = "missing")
InvalidWitness == ~(outcome = "invalid")
UnverifiedWitness == ~(outcome = "unverified")
=============================================================================
