-------------------------- MODULE BindingOwnership --------------------------
EXTENDS FiniteSets
Bindings == {"a", "b"}
Owners == {"worker1", "worker2"}
Pairs == Bindings \X Owners
VARIABLES declared, expected, observed, resourceWrites, typeMatches, phase, result
vars == <<declared, expected, observed, resourceWrites, typeMatches, phase, result>>
Init == /\ declared \in SUBSET Bindings /\ expected \in SUBSET Pairs
        /\ observed \in SUBSET Pairs /\ resourceWrites \in BOOLEAN
        /\ typeMatches \in BOOLEAN /\ phase = "pending" /\ result = "none"
HasOwner == \A binding \in declared : \E owner \in Owners : <<binding, owner>> \in expected
OnlyDeclared == \A pair \in expected : pair[1] \in declared
Map == /\ phase = "pending"
       /\ phase' = "done"
       /\ result' = IF HasOwner /\ OnlyDeclared /\ expected = observed /\ ~resourceWrites /\ typeMatches
                    THEN "mapped" ELSE "rejected"
       /\ UNCHANGED <<declared, expected, observed, resourceWrites, typeMatches>>
Next == Map
Spec == Init /\ [][Next]_vars
TypeOK == /\ declared \subseteq Bindings /\ expected \subseteq Pairs /\ observed \subseteq Pairs
          /\ resourceWrites \in BOOLEAN /\ typeMatches \in BOOLEAN
          /\ phase \in {"pending", "done"} /\ result \in {"none", "mapped", "rejected"}
ExactBindings == result = "mapped" => /\ observed = expected /\ OnlyDeclared /\ HasOwner
                                      /\ typeMatches /\ ~resourceWrites
UnattachedWitness == ~(phase = "done" /\ result = "rejected" /\ ~HasOwner)
WrongOwnerWitness == ~(phase = "done" /\ result = "rejected" /\ expected # observed)
SharedWitness == ~(phase = "done" /\ result = "mapped" /\ <<"a", "worker1">> \in expected /\ <<"a", "worker2">> \in expected)
WriteWitness == ~(phase = "done" /\ result = "rejected" /\ resourceWrites)
=============================================================================
