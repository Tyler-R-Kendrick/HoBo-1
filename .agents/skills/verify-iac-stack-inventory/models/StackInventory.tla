----------------------------- MODULE StackInventory -----------------------------
EXTENDS Naturals
CONSTANTS Existing, Guarded, Hidden
Names == {Existing, Guarded, Hidden}
VARIABLES stack, owned, reported, accepted, bad
vars == <<stack, owned, reported, accepted, bad>>
Init == /\ stack = {Existing} /\ owned = {} /\ reported = {}
        /\ accepted = FALSE /\ bad = FALSE
Register(n) == /\ ~accepted /\ n \in Names \ stack /\ n # Existing
               /\ stack' = stack \cup {n} /\ owned' = owned \cup {n}
               /\ UNCHANGED <<reported, accepted, bad>>
Bypass(n) == /\ ~accepted /\ n \in Names \ stack /\ n # Existing
             /\ stack' = stack \cup {n} /\ UNCHANGED <<owned, reported, accepted, bad>>
Remove == /\ ~accepted /\ Existing \in stack /\ stack' = stack \ {Existing}
          /\ UNCHANGED <<owned, reported, accepted, bad>>
Report(n) == /\ ~accepted /\ n \in owned /\ reported' = reported \cup {n}
             /\ UNCHANGED <<stack, owned, accepted, bad>>
Accept == /\ ~accepted /\ Existing \in stack
          /\ stack \ {Existing} \subseteq owned /\ owned \subseteq reported
          /\ accepted' = TRUE
          /\ bad' = (Existing \notin stack \/ ~(stack \ {Existing} \subseteq owned) \/ ~(owned \subseteq reported))
          /\ UNCHANGED <<stack, owned, reported>>
Next == (\E n \in Names: Register(n) \/ Bypass(n) \/ Report(n)) \/ Remove \/ Accept
Spec == Init /\ [][Next]_vars
TypeOK == /\ stack \subseteq Names /\ owned \subseteq Names /\ reported \subseteq Names
          /\ accepted \in BOOLEAN /\ bad \in BOOLEAN
InventoryComplete == ~bad
WitnessAccept == ~accepted
=============================================================================
