-------------------------- MODULE JobReservation --------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Requests
VARIABLES payload, reservation, phase, attempts, native, receipt, delivered, recovered, result
vars == <<payload, reservation, phase, attempts, native, receipt, delivered, recovered, result>>
Init == /\ payload \in [Requests -> {"a", "b"}] /\ reservation = "none"
        /\ phase = [r \in Requests |-> "new"] /\ attempts = 0
        /\ native = FALSE /\ receipt = FALSE /\ delivered = FALSE /\ recovered = FALSE /\ result = [r \in Requests |-> "none"]
Claim(r) == /\ phase[r] = "new"
            /\ IF reservation = "none"
               THEN /\ reservation' = payload[r] /\ phase' = [phase EXCEPT ![r] = "owner"]
                    /\ UNCHANGED result
               ELSE IF reservation = payload[r]
                    THEN /\ phase' = [phase EXCEPT ![r] = "observer"]
                         /\ UNCHANGED <<reservation, result>>
                    ELSE /\ phase' = [phase EXCEPT ![r] = "done"]
                         /\ result' = [result EXCEPT ![r] = "conflict"]
                         /\ UNCHANGED reservation
            /\ UNCHANGED <<payload, attempts, native, receipt, delivered, recovered>>
Dispatch(r) == /\ phase[r] \in {"owner", "inflight"} /\ attempts < 2
               /\ attempts = 0
               /\ attempts' = attempts + 1 /\ phase' = [phase EXCEPT ![r] = "inflight"]
               /\ UNCHANGED <<payload, reservation, native, receipt, delivered, recovered, result>>
ProviderAccept == /\ attempts > 0 /\ ~native /\ native' = TRUE
                  /\ UNCHANGED <<payload, reservation, phase, attempts, receipt, delivered, recovered, result>>
Persist == /\ native /\ ~receipt /\ receipt' = TRUE
           /\ UNCHANGED <<payload, reservation, phase, attempts, native, delivered, recovered, result>>
Delivery == /\ native /\ ~delivered /\ delivered' = TRUE /\ receipt' = TRUE
            /\ recovered' = (\E r \in Requests: result[r] = "unknown")
            /\ UNCHANGED <<payload, reservation, phase, attempts, native, result>>
Accept(r) == /\ phase[r] \in {"inflight", "observer"} /\ receipt
             /\ phase' = [phase EXCEPT ![r] = "done"]
             /\ result' = [result EXCEPT ![r] = "accepted"]
             /\ UNCHANGED <<payload, reservation, attempts, native, receipt, delivered, recovered>>
Uncertain(r) == /\ phase[r] \in {"owner", "inflight", "observer"}
                /\ phase' = [phase EXCEPT ![r] = "done"]
                /\ result' = [result EXCEPT ![r] = "unknown"]
                /\ UNCHANGED <<payload, reservation, attempts, native, receipt, delivered, recovered>>
Spec == Init /\ [][(\E r \in Requests: Claim(r) \/ Dispatch(r) \/ Accept(r) \/ Uncertain(r)) \/ ProviderAccept \/ Persist \/ Delivery]_vars
TypeOK == /\ payload \in [Requests -> {"a", "b"}] /\ reservation \in {"a", "b", "none"}
          /\ attempts \in 0..2 /\ native \in BOOLEAN /\ receipt \in BOOLEAN /\ delivered \in BOOLEAN /\ recovered \in BOOLEAN
          /\ phase \in [Requests -> {"new", "owner", "observer", "inflight", "done"}]
          /\ result \in [Requests -> {"none", "accepted", "conflict", "unknown"}]
AtMostOneDispatch == attempts <= 1
ReceiptMeansAccepted == receipt => native
NoFalseSuccess == \A r \in Requests: result[r] = "accepted" => native /\ receipt
NoFalseConflict == \A r \in Requests: result[r] = "conflict" => reservation # payload[r]
WitnessLostAccepted == ~(native /\ \E r \in Requests: result[r] = "unknown")
WitnessRecovered == ~recovered
WitnessConflict == ~(\E r \in Requests: result[r] = "conflict")
WitnessReplay == ~(\E r \in Requests: phase[r] = "observer" /\ receipt)
=============================================================================
