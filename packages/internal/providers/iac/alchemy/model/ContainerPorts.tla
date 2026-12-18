-------------------- MODULE ContainerPorts --------------------
EXTENDS FiniteSets
Names == {"api", "metrics"}
Numbers == {"80", "81"}
Absent == "absent"
Configs == [Names -> Numbers \cup {Absent}]
VARIABLES declared, external, mapped, output
vars == <<declared, external, mapped, output>>
Present == {name \in Names : declared[name] # Absent}
NonEmpty == Present # {}
Private == external \cap Present = {}
Unique == \A left, right \in Present : left # right => declared[left] # declared[right]
Init == /\ declared \in Configs /\ external \in SUBSET Names
        /\ mapped = FALSE /\ output = [name \in Names |-> Absent]
Map == /\ ~mapped /\ NonEmpty /\ Private /\ Unique
       /\ mapped' = TRUE /\ output' = declared
       /\ UNCHANGED <<declared, external>>
Next == Map
Spec == Init /\ [][Next]_vars
SafeMapping == mapped => /\ NonEmpty /\ Private /\ Unique /\ output = declared
WitnessTwoPorts == ~(mapped /\ Cardinality(Present) = 2)
=============================================================================
