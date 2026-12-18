------------------------- MODULE CloudflareMessagingRequests -------------------------
EXTENDS Naturals, FiniteSets
Requests == {1, 2}
VARIABLES phase, alive, occupied, leaked, bindingCurrent, stale, staleDispatch
vars == <<phase, alive, occupied, leaked, bindingCurrent, stale, staleDispatch>>
Init == /\ phase = [r \in Requests |-> "idle"]
        /\ alive = Requests /\ occupied = {} /\ leaked = FALSE
        /\ bindingCurrent = TRUE /\ stale = FALSE /\ staleDispatch = FALSE
Dispatch(r) == /\ r \in alive /\ phase[r] = "idle" /\ bindingCurrent
               /\ Cardinality(occupied) < 1
               /\ occupied' = occupied \cup {r}
               /\ phase' = [phase EXCEPT ![r] = "running"]
               /\ staleDispatch' = (staleDispatch \/ ~bindingCurrent)
               /\ UNCHANGED <<alive, leaked, bindingCurrent, stale>>
Timeout(r) == /\ phase[r] = "running"
              /\ phase' = [phase EXCEPT ![r] = "timedout"]
              /\ UNCHANGED <<alive, occupied, leaked, bindingCurrent, stale, staleDispatch>>
Complete(r) == /\ phase[r] \in {"running", "timedout"}
               /\ occupied' = occupied \ {r}
               /\ phase' = [phase EXCEPT ![r] = "complete"]
               /\ UNCHANGED <<alive, leaked, bindingCurrent, stale, staleDispatch>>
Close(r) == /\ r \in alive /\ alive' = alive \ {r}
            /\ UNCHANGED <<phase, occupied, leaked, bindingCurrent, stale, staleDispatch>>
ChangeBinding == /\ bindingCurrent /\ bindingCurrent' = FALSE
                 /\ UNCHANGED <<phase, alive, occupied, leaked, stale, staleDispatch>>
Disclose(r) == /\ phase[r] = "complete" /\ r \in alive /\ bindingCurrent
               /\ leaked' = (leaked \/ (r \notin alive))
               /\ stale' = (stale \/ ~bindingCurrent)
               /\ phase' = [phase EXCEPT ![r] = "disclosed"]
               /\ UNCHANGED <<alive, occupied, bindingCurrent, staleDispatch>>
Next == ChangeBinding \/ (\E r \in Requests: Dispatch(r) \/ Timeout(r) \/ Complete(r) \/ Close(r) \/ Disclose(r))
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in [Requests -> {"idle", "running", "timedout", "complete", "disclosed"}]
          /\ alive \subseteq Requests /\ occupied \subseteq Requests /\ leaked \in BOOLEAN
          /\ bindingCurrent \in BOOLEAN /\ stale \in BOOLEAN /\ staleDispatch \in BOOLEAN
SharedCapacity == Cardinality(occupied) <= 1
InFlightReserved == \A r \in Requests: phase[r] \in {"running", "timedout"} => r \in occupied
NoRetiredDisclosure == ~leaked
NoStaleDisclosure == ~stale
NoStaleDispatch == ~staleDispatch
NeverDisclosed == \A r \in Requests: phase[r] # "disclosed"
=============================================================================
