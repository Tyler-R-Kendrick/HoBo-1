------------------------ MODULE ExternalCheckCapacity ------------------------
EXTENDS Naturals
VARIABLES active, slot, timedOut
vars == <<active, slot, timedOut>>
Init == /\ active = 0 /\ slot = FALSE /\ timedOut = FALSE
Dispatch == /\ ~slot /\ active < 2
            /\ active' = active + 1 /\ slot' = TRUE /\ timedOut' = FALSE
Timeout == /\ active > 0 /\ ~timedOut
           /\ timedOut' = TRUE /\ UNCHANGED <<active, slot>>
Settle == /\ active > 0
          /\ active' = active - 1 /\ slot' = FALSE /\ timedOut' = FALSE
Next == Dispatch \/ Timeout \/ Settle
Spec == Init /\ [][Next]_vars
Capacity == /\ active <= 1 /\ (active > 0 => slot)
TimeoutWitness == ~timedOut
=============================================================================
