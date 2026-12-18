----------------------------- MODULE PairedDelivery -----------------------------
EXTENDS Naturals
VARIABLES phase, qualified, active, uncertain, matched, corrected, sentProduction
vars == <<phase, qualified, active, uncertain, matched, corrected, sentProduction>>
Init == /\ phase = "check"
        /\ qualified = FALSE /\ active = TRUE /\ uncertain = FALSE
        /\ matched = FALSE /\ corrected = FALSE
        /\ sentProduction = FALSE
Check == /\ phase = "check"
         /\ active' \in BOOLEAN
         /\ phase' = IF active' THEN "send" ELSE "closed"
         /\ UNCHANGED <<qualified, uncertain, matched, corrected, sentProduction>>
BeforeDispatch == /\ phase = "send" /\ phase' = "paused"
                  /\ UNCHANGED <<qualified, active, uncertain, matched, corrected, sentProduction>>
Correct == /\ phase = "paused"
           /\ phase' \in {"check", "closed"}
           /\ corrected' = (phase' = "check")
           /\ UNCHANGED <<qualified, active, uncertain, matched, sentProduction>>
Unconfirmed == /\ phase = "send"
               /\ uncertain' = TRUE /\ phase' = "closed"
               /\ UNCHANGED <<qualified, active, matched, corrected, sentProduction>>
Preview == /\ phase = "send" /\ ~qualified
           /\ phase' = "check" /\ qualified' = TRUE
           /\ UNCHANGED <<active, uncertain, matched, corrected, sentProduction>>
Production == /\ phase = "send" /\ qualified
              /\ sentProduction' = TRUE
              /\ matched' \in BOOLEAN
              /\ phase' = IF matched' THEN "done" ELSE "closed"
              /\ UNCHANGED <<qualified, active, uncertain, corrected>>
Wait == /\ phase \in {"closed", "done"} /\ UNCHANGED vars
Next == Check \/ BeforeDispatch \/ Correct \/ Unconfirmed \/ Preview \/ Production \/ Wait
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in {"check", "send", "paused", "closed", "done"}
          /\ qualified \in BOOLEAN /\ active \in BOOLEAN /\ uncertain \in BOOLEAN
          /\ matched \in BOOLEAN /\ corrected \in BOOLEAN /\ sentProduction \in BOOLEAN
NoReplay == uncertain => phase # "send"
RequiresActiveSession == phase = "send" => active
QualifiedBeforeProduction == sentProduction => qualified
IdenticalFreight == phase = "done" => matched
NoCorrectedPromotion == ~(phase = "done" /\ corrected)
NoLateAmbiguity == ~(qualified /\ uncertain /\ phase = "closed")
=============================================================================
