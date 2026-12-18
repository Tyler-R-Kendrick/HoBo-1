------------------------ MODULE WebSocketDispatcherBound ------------------------
EXTENDS Naturals
VARIABLES dispatchers, inFlight, rejected
vars == <<dispatchers, inFlight, rejected>>
Init == /\ dispatchers = 0 /\ inFlight = 0 /\ rejected = FALSE
Create == /\ dispatchers = 0 /\ dispatchers' = dispatchers + 1
          /\ UNCHANGED <<inFlight, rejected>>
RejectDuplicate == /\ dispatchers > 0 /\ rejected' = TRUE
                   /\ UNCHANGED <<dispatchers, inFlight>>
Begin == /\ inFlight < dispatchers /\ inFlight' = inFlight + 1
         /\ UNCHANGED <<dispatchers, rejected>>
Complete == /\ inFlight > 0 /\ inFlight' = inFlight - 1
            /\ UNCHANGED <<dispatchers, rejected>>
Next == Create \/ RejectDuplicate \/ Begin \/ Complete
Spec == Init /\ [][Next]_vars
TypeOK == /\ dispatchers \in 0..2 /\ inFlight \in 0..2 /\ rejected \in BOOLEAN
SingleDispatcher == dispatchers <= 1
GlobalCapacity == inFlight <= 1
WitnessInvocation == inFlight # 1
WitnessRejection == ~rejected
=============================================================================
