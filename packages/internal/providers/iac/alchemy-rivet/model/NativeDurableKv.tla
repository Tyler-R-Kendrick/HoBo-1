---------------------------- MODULE NativeDurableKv ----------------------------
EXTENDS Naturals, FiniteSets, Sequences
VARIABLES kind, state, active, committed, resolved
vars == <<kind, state, active, committed, resolved>>
Init == /\ kind \in {"read", "write", "delete"} /\ state = "idle"
        /\ active = FALSE /\ committed = FALSE /\ resolved = FALSE
Begin == /\ state = "idle" /\ state' = "pending" /\ active' = TRUE
         /\ UNCHANGED <<kind, committed, resolved>>
Commit == /\ state = "pending" /\ kind # "read" /\ ~committed
          /\ committed' = TRUE /\ UNCHANGED <<kind, state, active, resolved>>
Complete == /\ state = "pending" /\ state' = "ok" /\ active' = FALSE /\ resolved' = TRUE
            /\ committed' = (committed \/ kind # "read") /\ UNCHANGED kind
Fail == /\ state = "pending" /\ state' = IF kind = "read" THEN "unavailable" ELSE "unknown"
        /\ active' = FALSE /\ resolved' = TRUE /\ UNCHANGED <<kind, committed>>
Timeout == /\ state = "pending" /\ state' = IF kind = "read" THEN "unavailable" ELSE "unknown"
           /\ UNCHANGED <<kind, active, committed, resolved>>
Settle == /\ state \in {"unavailable", "unknown"} /\ active
          /\ active' = FALSE /\ resolved' = TRUE /\ UNCHANGED <<kind, state, committed>>
Next == Begin \/ Commit \/ Complete \/ Fail \/ Timeout \/ Settle
Spec == Init /\ [][Next]_vars
TypeOK == /\ kind \in {"read", "write", "delete"} /\ state \in {"idle", "pending", "ok", "unavailable", "unknown"}
          /\ active \in BOOLEAN /\ committed \in BOOLEAN /\ resolved \in BOOLEAN
NoFalseDenial == committed => state # "unavailable"
UnresolvedHoldsCapacity == state \in {"unavailable", "unknown"} /\ ~resolved => active
Namespaces == {"a", "a:b"}
Keys == {"x", "b:x"}
Encode(namespace, key) == IF namespace = "a" THEN "1:a:" \o key ELSE "3:a:b:" \o key
ScopeIsolation == \A a,b \in Namespaces, x,y \in Keys: Encode(a,x) = Encode(b,y) => a = b /\ x = y
WitnessUncertainCommit == ~(committed /\ state = "unknown")
WitnessReadTimeout == ~(kind = "read" /\ state = "unavailable" /\ active)
=============================================================================
