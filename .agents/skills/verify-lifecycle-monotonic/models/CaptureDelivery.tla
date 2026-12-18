--------------------------- MODULE CaptureDelivery ---------------------------
EXTENDS Naturals
CONSTANTS SingleFlight, RecheckBeforeWrite, RecheckAfterWrite
Tickets == {"t1", "t2"}
Terminal == {"stored", "closed", "expired"}
States == {"none", "open"} \cup Terminal
VARIABLES state, delivering, writing, delivered, final, lateDelivery
vars == <<state, delivering, writing, delivered, final, lateDelivery>>

Init == /\ state = [t \in Tickets |-> "none"]
        /\ delivering = [t \in Tickets |-> 0]
        /\ writing = [t \in Tickets |-> 0]
        /\ delivered = [t \in Tickets |-> 0]
        /\ final = [t \in Tickets |-> "none"]
        /\ lateDelivery = FALSE

Settle(next) ==
  /\ state' = next
  /\ final' = [t \in Tickets |->
                 IF final[t] = "none" /\ next[t] \in Terminal THEN next[t] ELSE final[t]]

Open == /\ state["t1"] = "none"
        /\ Settle([state EXCEPT !["t1"] = "open"])
        /\ UNCHANGED <<delivering, writing, delivered, lateDelivery>>

Replace == /\ state["t1"] \in {"open", "stored"} /\ state["t2"] = "none"
           /\ Settle([state EXCEPT !["t1"] = IF @ = "open" THEN "closed" ELSE @, !["t2"] = "open"])
           /\ UNCHANGED <<delivering, writing, delivered, lateDelivery>>

Submit(t) == /\ state[t] = "open" /\ delivering[t] < 2
             /\ (delivering[t] = 0 \/ ~SingleFlight)
             /\ delivering' = [delivering EXCEPT ![t] = @ + 1]
             /\ UNCHANGED <<state, writing, delivered, final, lateDelivery>>

StartWrite(t) ==
  /\ delivering[t] > writing[t]
  /\ IF state[t] = "open" \/ ~RecheckBeforeWrite
       THEN /\ writing' = [writing EXCEPT ![t] = @ + 1]
            /\ delivered' = [delivered EXCEPT ![t] = @ + 1]
            /\ lateDelivery' = (lateDelivery \/ state[t] # "open")
            /\ UNCHANGED delivering
       ELSE /\ delivering' = [delivering EXCEPT ![t] = @ - 1]
            /\ UNCHANGED <<writing, delivered, lateDelivery>>
  /\ UNCHANGED <<state, final>>

FinishWrite(t) ==
  /\ writing[t] > 0
  /\ writing' = [writing EXCEPT ![t] = @ - 1]
  /\ delivering' = [delivering EXCEPT ![t] = @ - 1]
  /\ IF state[t] = "open" \/ ~RecheckAfterWrite
       THEN Settle([state EXCEPT ![t] = "stored"])
       ELSE UNCHANGED <<state, final>>
  /\ UNCHANGED <<delivered, lateDelivery>>

FailWrite(t) ==
  /\ writing[t] > 0
  /\ writing' = [writing EXCEPT ![t] = @ - 1]
  /\ delivering' = [delivering EXCEPT ![t] = @ - 1]
  /\ delivered' = [delivered EXCEPT ![t] = @ - 1]
  /\ UNCHANGED <<state, final, lateDelivery>>

End == /\ Settle([t \in Tickets |-> IF state[t] = "open" THEN "closed" ELSE state[t]])
       /\ UNCHANGED <<delivering, writing, delivered, lateDelivery>>

Expire(t) == /\ state[t] = "open"
             /\ Settle([state EXCEPT ![t] = "expired"])
             /\ UNCHANGED <<delivering, writing, delivered, lateDelivery>>

Next == \/ Open \/ Replace \/ End
        \/ \E t \in Tickets : Submit(t) \/ StartWrite(t) \/ FinishWrite(t)
                              \/ FailWrite(t) \/ Expire(t)
Spec == Init /\ [][Next]_vars

TypeOK == /\ state \in [Tickets -> States] /\ final \in [Tickets -> {"none"} \cup Terminal]
          /\ delivering \in [Tickets -> 0..2] /\ writing \in [Tickets -> 0..2]
          /\ delivered \in [Tickets -> 0..2] /\ lateDelivery \in BOOLEAN
TerminalAbsorbing == \A t \in Tickets : final[t] # "none" => state[t] = final[t]
AtMostOnceDelivery == /\ \A t \in Tickets : delivered[t] <= 1
                      /\ ~lateDelivery
=============================================================================
