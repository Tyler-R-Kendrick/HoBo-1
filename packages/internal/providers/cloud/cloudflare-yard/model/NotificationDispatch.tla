------------------------ MODULE NotificationDispatch ------------------------
VARIABLES valid, entry, capacity, dispatchAuth, sentOk, receiptOk, completionAuth,
          phase, dispatched, outcome
vars == <<valid, entry, capacity, dispatchAuth, sentOk, receiptOk, completionAuth,
          phase, dispatched, outcome>>
Init == /\ valid \in BOOLEAN /\ entry \in BOOLEAN /\ capacity \in BOOLEAN
        /\ dispatchAuth \in BOOLEAN /\ sentOk \in BOOLEAN /\ receiptOk \in BOOLEAN
        /\ completionAuth \in BOOLEAN /\ phase = "pending"
        /\ dispatched = FALSE /\ outcome = "none"
Decide == /\ phase = "pending"
          /\ phase' = "done"
          /\ dispatched' = (valid /\ entry /\ capacity /\ dispatchAuth)
          /\ outcome' = IF ~valid THEN "invalid"
                        ELSE IF ~entry THEN "unauthorized"
                        ELSE IF ~capacity THEN "capacity"
                        ELSE IF ~dispatchAuth THEN "unauthorized"
                        ELSE IF sentOk /\ receiptOk /\ completionAuth
                             THEN "accepted" ELSE "unknown"
          /\ UNCHANGED <<valid, entry, capacity, dispatchAuth, sentOk, receiptOk, completionAuth>>
Next == Decide
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in {"pending", "done"} /\ dispatched \in BOOLEAN
          /\ outcome \in {"none", "invalid", "unauthorized", "capacity", "accepted", "unknown"}
BeforeDispatch == dispatched => valid /\ entry /\ capacity /\ dispatchAuth
RejectedBeforeSend == outcome \in {"invalid", "unauthorized", "capacity"} => ~dispatched
AcceptedEvidence == outcome = "accepted" => dispatched /\ sentOk /\ receiptOk /\ completionAuth
UnknownAfterSend == outcome = "unknown" => dispatched
InvalidWitness == ~(outcome = "invalid")
CapacityWitness == ~(outcome = "capacity")
RevokedWitness == ~(outcome = "unauthorized" /\ entry /\ ~dispatchAuth)
AcceptedWitness == ~(outcome = "accepted")
UnknownWitness == ~(outcome = "unknown")
=============================================================================
