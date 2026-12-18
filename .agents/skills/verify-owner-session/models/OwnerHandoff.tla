------------------------------ MODULE OwnerHandoff ------------------------------
EXTENDS Naturals
VARIABLES epoch, ticketUsed, active, awaiting, answers, recovered, peer, exactBody
vars == <<epoch, ticketUsed, active, awaiting, answers, recovered, peer, exactBody>>
ClearReply == /\ recovered' = FALSE /\ peer' = 0 /\ exactBody' = FALSE
Init == /\ epoch = 1 /\ ticketUsed = 0 /\ active = TRUE /\ awaiting = TRUE
        /\ answers = 0 /\ recovered = FALSE /\ peer = 0 /\ exactBody = FALSE
Recover == /\ active /\ awaiting
           /\ peer' \in 0..3 /\ peer' = epoch
           /\ exactBody' \in BOOLEAN /\ exactBody' = TRUE
           /\ recovered' = TRUE
           /\ UNCHANGED <<epoch, ticketUsed, active, awaiting, answers>>
Resume == /\ active /\ epoch < 3
          /\ ticketUsed' \in 0..3 /\ ticketUsed' = epoch
          /\ epoch' = epoch + 1 /\ awaiting' = TRUE
          /\ ClearReply
          /\ UNCHANGED <<active, answers>>
Poll == /\ active /\ awaiting /\ awaiting' = FALSE
        /\ ClearReply
        /\ UNCHANGED <<epoch, ticketUsed, active, answers>>
Answer == /\ active /\ answers = 0 /\ answers' = answers + 1
          /\ awaiting' = FALSE /\ ClearReply
          /\ UNCHANGED <<epoch, ticketUsed, active>>
Expire == /\ active /\ active' = FALSE /\ ClearReply
          /\ UNCHANGED <<epoch, ticketUsed, awaiting, answers>>
Next == Recover \/ Resume \/ Poll \/ Answer \/ Expire \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars
TypeOK == /\ epoch \in 1..3 /\ ticketUsed \in 0..3 /\ peer \in 0..3
          /\ answers \in 0..2 /\ recovered \in BOOLEAN /\ exactBody \in BOOLEAN
          /\ active \in BOOLEAN /\ awaiting \in BOOLEAN
BoundReply == recovered => active /\ awaiting /\ exactBody /\ peer = epoch
RotatedTicket == ticketUsed + 1 = epoch
OneAnswer == answers <= 1
NoRecoveredRotation == ~(recovered /\ epoch = 3 /\ answers = 1)
=============================================================================
