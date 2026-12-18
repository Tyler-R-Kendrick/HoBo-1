----------------------------- MODULE RivetMixedPool -----------------------------
EXTENDS Naturals
VARIABLES external, owner, shared, app, bad
vars == <<external, owner, shared, app, bad>>
Init == /\ external = FALSE /\ owner = FALSE /\ shared = FALSE /\ app = FALSE /\ bad = FALSE
External == /\ ~external /\ external' = TRUE /\ UNCHANGED <<owner, shared, app, bad>>
Owner == /\ ~owner /\ external /\ owner' = TRUE /\ bad' = (bad \/ ~external)
         /\ UNCHANGED <<external, shared, app>>
Shared == /\ ~shared /\ owner /\ shared' = TRUE /\ bad' = (bad \/ ~owner)
          /\ UNCHANGED <<external, owner, app>>
Application == /\ ~app /\ external /\ owner /\ shared /\ app' = TRUE
               /\ bad' = (bad \/ ~external \/ ~owner \/ ~shared)
               /\ UNCHANGED <<external, owner, shared>>
Next == External \/ Owner \/ Shared \/ Application
Spec == Init /\ [][Next]_vars
TypeOK == /\ external \in BOOLEAN /\ owner \in BOOLEAN /\ shared \in BOOLEAN
          /\ app \in BOOLEAN /\ bad \in BOOLEAN
SafeComposition == ~bad
WitnessApplication == ~app
=============================================================================
