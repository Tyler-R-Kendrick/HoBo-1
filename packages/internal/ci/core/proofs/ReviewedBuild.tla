-------------------------- MODULE ReviewedBuild --------------------------
EXTENDS Naturals, FiniteSets
VARIABLES enrolled, head, claimed, started, ready
vars == <<enrolled,head,claimed,started,ready>>
Revisions == {1,2}
Init == /\ enrolled = TRUE
        /\ head = 1
        /\ claimed = {}
        /\ started = {}
        /\ ready = {}
Claim(r) == /\ enrolled /\ r = head /\ r \notin claimed
            /\ claimed' = claimed \cup {r}
            /\ UNCHANGED <<enrolled, head, started, ready>>
Start(r) == /\ enrolled /\ r = head /\ r \in claimed /\ r \notin started
            /\ started' = started \cup {r}
            /\ UNCHANGED <<enrolled,head,claimed,ready>>
Finish(r) == /\ enrolled /\ head = r /\ r \in started
             /\ ready' = {r}
             /\ UNCHANGED <<enrolled,head,claimed,started>>
Advance == /\ head=1 /\ head'=2 /\ ready'={}
           /\ UNCHANGED <<enrolled,claimed,started>>
Revoke == /\ enrolled /\ enrolled'=FALSE /\ ready'={}
          /\ UNCHANGED <<head,claimed,started>>
Next == (\E r \in Revisions : Claim(r) \/ Start(r) \/ Finish(r)) \/ Advance \/ Revoke
Bounded == started \subseteq claimed /\ claimed \subseteq Revisions /\ ready \subseteq started
Current == ready = {} \/ (enrolled /\ ready={head})
Spec == Init /\ [][Next]_vars
=============================================================================
