----------------------------- MODULE StackBindings -----------------------------
EXTENDS Naturals
CONSTANTS Existing, Owned, Foreign
Names == {Existing, Owned, Foreign}
VARIABLES bindings, owned, accepted, bad
vars == <<bindings, owned, accepted, bad>>
Init == /\ bindings = {Existing} /\ owned = {} /\ accepted = FALSE /\ bad = FALSE
Register == /\ ~accepted /\ owned' = {Owned}
            /\ UNCHANGED <<bindings, accepted, bad>>
Add(n) == /\ ~accepted /\ n \in Names \ bindings /\ bindings' = bindings \cup {n}
          /\ UNCHANGED <<owned, accepted, bad>>
Remove == /\ ~accepted /\ Existing \in bindings /\ bindings' = bindings \ {Existing}
          /\ UNCHANGED <<owned, accepted, bad>>
Accept == /\ ~accepted /\ Existing \in bindings /\ bindings \ {Existing} \subseteq owned
          /\ accepted' = TRUE
          /\ bad' = (Existing \notin bindings \/ ~(bindings \ {Existing} \subseteq owned))
          /\ UNCHANGED <<bindings, owned>>
Next == Register \/ (\E n \in Names: Add(n)) \/ Remove \/ Accept
Spec == Init /\ [][Next]_vars
TypeOK == /\ bindings \subseteq Names /\ owned \subseteq Names /\ accepted \in BOOLEAN /\ bad \in BOOLEAN
BindingOwnership == ~bad
WitnessAccept == ~accepted
=============================================================================
