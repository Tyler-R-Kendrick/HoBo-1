---------------------------- MODULE OwnerExchange ----------------------------
EXTENDS Naturals
CONSTANT Limit
VARIABLES initial, phase, calls, packets, first, second
vars == <<initial, phase, calls, packets, first, second>>
Results == {"ok", "offline", "refused", "closed"}
Init == /\ initial \in BOOLEAN /\ phase = "submit"
        /\ calls = 0 /\ packets = 0 /\ first = "none" /\ second = "none"
Active == phase \in {"submit", "recover"}
Route(reply) ==
    IF reply = "ok" THEN "success"
    ELSE IF ~initial \/ reply = "closed" THEN "stop"
    ELSE IF calls = 1 /\ first = "offline" /\ reply = "refused" THEN "submit"
    ELSE IF calls > 0 /\ reply = "refused" THEN "stop"
    ELSE IF calls + 1 = Limit THEN "stop"
    ELSE "recover"
Exchange ==
    /\ Active
    /\ calls' = calls + 1
    /\ packets' = IF phase = "submit" THEN packets + 1 ELSE packets
    /\ \E reply \in Results :
          /\ phase' = Route(reply)
          /\ first' = IF calls = 0 THEN reply ELSE first
          /\ second' = IF calls = 1 THEN reply ELSE second
    /\ UNCHANGED initial
Next == Exchange \/ (~Active /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Exchange)
TypeOK == /\ initial \in BOOLEAN /\ phase \in {"submit", "recover", "success", "stop"}
          /\ first \in Results \cup {"none"} /\ second \in Results \cup {"none"}
          /\ packets \in 0..Limit /\ calls \in 0..Limit
BoundedCalls == Active => calls < Limit
NoActionReplay == ~initial => calls <= 1 /\ (calls > 0 => ~Active)
DoubleDenialStops == first = "refused" /\ second = "refused" =>
                     phase = "stop" /\ calls = 2 /\ packets = 1
SecondPacket == /\ packets <= 2
                /\ (packets = 2 => initial /\ first = "offline" /\ second = "refused" /\ calls = 3)
Settles == <> ~Active
NoLateProcessing == ~(phase = "success" /\ packets = 2)
NoRecoveredReply == ~(phase = "success" /\ packets = 1 /\ calls = 3)
NoDoubleDenial == ~(first = "refused" /\ second = "refused")
=============================================================================
