------------------------- MODULE WebSocketClose -------------------------
EXTENDS Naturals
VARIABLES state, result, dispatched, sent, sentAtClose, events, active, localSuccess, externalEvidence
vars == <<state, result, dispatched, sent, sentAtClose, events, active, localSuccess, externalEvidence>>
Init == /\ state = "open" /\ result = "none" /\ dispatched = FALSE
        /\ sent = 0 /\ sentAtClose = 0 /\ events = 0 /\ active = FALSE
        /\ localSuccess = FALSE /\ externalEvidence \in BOOLEAN
Send == /\ state = "open" /\ result = "none" /\ sent < 1
        /\ sent' = sent + 1 /\ UNCHANGED <<state, result, dispatched, sentAtClose, events, active, localSuccess, externalEvidence>>
Deny == /\ state = "open" /\ result = "none" /\ result' = "denied"
        /\ UNCHANGED <<state, dispatched, sent, sentAtClose, events, active, localSuccess, externalEvidence>>
Dispatch == /\ state = "open" /\ result = "none" /\ state' = "closing"
            /\ result' = "pending" /\ dispatched' = TRUE /\ sentAtClose' = sent
            /\ UNCHANGED <<sent, events, active, localSuccess, externalEvidence>>
Complete == /\ result = "pending" /\ result' \in {"accepted", "unknown"} /\ localSuccess' = TRUE
            /\ UNCHANGED <<state, dispatched, sent, sentAtClose, events, active, externalEvidence>>
Timeout == /\ result = "pending" /\ result' = "unknown"
           /\ UNCHANGED <<state, dispatched, sent, sentAtClose, events, active, localSuccess, externalEvidence>>
LateSuccess == /\ result = "unknown" /\ ~localSuccess /\ localSuccess' = TRUE
               /\ UNCHANGED <<state, result, dispatched, sent, sentAtClose, events, active, externalEvidence>>
BeginCallback == /\ state = "open" /\ ~active /\ active' = TRUE
                 /\ UNCHANGED <<state, result, dispatched, sent, sentAtClose, events, localSuccess, externalEvidence>>
FinishCallback == /\ active /\ active' = FALSE
                  /\ UNCHANGED <<state, result, dispatched, sent, sentAtClose, events, localSuccess, externalEvidence>>
CloseEvent == /\ state = "closing" /\ ~active /\ (localSuccess \/ externalEvidence)
              /\ state' = "closed" /\ events' = events + 1
              /\ UNCHANGED <<result, dispatched, sent, sentAtClose, active, localSuccess, externalEvidence>>
Spec == Init /\ [][Send \/ Deny \/ Dispatch \/ Complete \/ Timeout \/ LateSuccess \/ BeginCallback \/ FinishCallback \/ CloseEvent]_vars
TypeOK == /\ state \in {"open", "closing", "closed"}
          /\ result \in {"none", "denied", "pending", "accepted", "unknown"}
          /\ dispatched \in BOOLEAN /\ active \in BOOLEAN /\ localSuccess \in BOOLEAN /\ externalEvidence \in BOOLEAN
          /\ sent \in 0..1 /\ sentAtClose \in 0..1 /\ events \in 0..1
NoFalseDenial == result = "denied" => ~dispatched
NoSendAfterDispatch == dispatched => sent = sentAtClose
OneCloseEvent == (state = "closed") = (events = 1)
EventAfterDispatch == events = 1 => dispatched
NoCloseWhileActive == events = 1 => ~active
CloseHasEvidence == events = 1 => localSuccess \/ externalEvidence
WitnessUnknown == ~(result = "unknown")
WitnessClosedBeforeReply == ~(state = "closed" /\ result = "pending")
WitnessLateRecovery == ~(state = "closed" /\ result = "unknown" /\ localSuccess)
=============================================================================
