------------------------- MODULE RivetExternalLifecycle -------------------------
EXTENDS Naturals
VARIABLES mode, active, phase, badStart, badResponse
vars == <<mode, active, phase, badStart, badResponse>>
Init == /\ mode \in {"topic", "topicless"} /\ active = TRUE /\ phase = "idle"
        /\ badStart = FALSE /\ badResponse = FALSE
Begin == /\ phase = "idle" /\ active /\ phase' = "verifying"
         /\ UNCHANGED <<mode, active, badStart, badResponse>>
Revoke == /\ active /\ active' = FALSE
          /\ UNCHANGED <<mode, phase, badStart, badResponse>>
Authorize == /\ phase = "verifying" /\ active /\ phase' = "handling"
             /\ badStart' = (badStart \/ ~active)
             /\ UNCHANGED <<mode, active, badResponse>>
Finish == /\ phase = "handling" /\ active /\ phase' = "responded"
          /\ badResponse' = (badResponse \/ ~active)
          /\ UNCHANGED <<mode, active, badStart>>
Uncertain == /\ phase = "handling" /\ ~active /\ phase' = "uncertain"
             /\ UNCHANGED <<mode, active, badStart, badResponse>>
Next == Begin \/ Revoke \/ Authorize \/ Finish \/ Uncertain
Spec == Init /\ [][Next]_vars
TypeOK == /\ mode \in {"topic", "topicless"} /\ active \in BOOLEAN
          /\ phase \in {"idle", "verifying", "handling", "responded", "uncertain"}
          /\ badStart \in BOOLEAN /\ badResponse \in BOOLEAN
NoStartAfterRevoke == ~badStart
NoResponseAfterRevoke == ~badResponse
WitnessTopic == ~(mode = "topic" /\ phase = "responded")
WitnessTopicless == ~(mode = "topicless" /\ phase = "responded")
WitnessTopicUncertain == ~(mode = "topic" /\ phase = "uncertain")
WitnessTopiclessUncertain == ~(mode = "topicless" /\ phase = "uncertain")
=============================================================================
