----------------------- MODULE Recovery -----------------------
EXTENDS Naturals, FiniteSets

VARIABLES writers, schedulers, phase, src, dst, committed, epoch, pending, deliveries, last, stale

vars == <<writers, schedulers, phase, src, dst, committed, epoch, pending, deliveries, last, stale>>
data == <<writers, schedulers, phase, src, dst, committed>>
control == <<epoch, pending, deliveries, last, stale>>
Ids == 1..3

Init ==
    /\ writers = {"old"}
    /\ schedulers = {"old"}
    /\ phase = "source"
    /\ src = {}
    /\ dst = {}
    /\ committed = {}
    /\ epoch = 1
    /\ pending = TRUE
    /\ deliveries = 0
    /\ last = 0
    /\ stale = FALSE

Write ==
    /\ writers # {}
    /\ \E i \in Ids \ committed :
         /\ committed' = committed \cup {i}
         /\ src' = IF "old" \in writers THEN src \cup {i} ELSE src
         /\ dst' = IF "new" \in writers THEN dst \cup {i} ELSE dst
    /\ UNCHANGED <<writers, schedulers, phase, control>>

Fence ==
    /\ phase = "source"
    /\ phase' = "frozen"
    /\ writers' = writers \ {"old"}
    /\ schedulers' = schedulers \ {"old"}
    /\ UNCHANGED <<src, dst, committed, control>>

Copy ==
    /\ phase = "frozen"
    /\ phase' = "staged"
    /\ dst' = src
    /\ UNCHANGED <<writers, schedulers, src, committed, control>>

Activate ==
    /\ phase = "staged"
    /\ dst = src
    /\ phase' = "live"
    /\ writers' = writers \cup {"new"}
    /\ schedulers' = schedulers \cup {"new"}
    /\ UNCHANGED <<src, dst, committed, control>>

Fail ==
    /\ phase \in {"frozen", "staged", "live"}
    /\ phase' = IF phase = "live" THEN "hold" ELSE "source"
    /\ dst' = IF phase = "live" THEN dst ELSE {}
    /\ writers' = IF phase = "live" THEN {} ELSE {"old"}
    /\ schedulers' = IF phase = "live" THEN {} ELSE {"old"}
    /\ UNCHANGED <<src, committed, control>>

Claim ==
    /\ epoch < 3
    /\ epoch' = epoch + 1
    /\ UNCHANGED <<data, pending, deliveries, last, stale>>

Dispatch ==
    /\ pending
    /\ schedulers # {}
    /\ \E holder \in 1..epoch :
         /\ holder = epoch
         /\ last' = holder
         /\ stale' = stale \/ holder < epoch
    /\ pending' = FALSE
    /\ deliveries' = deliveries + 1
    /\ UNCHANGED <<data, epoch>>

Next == Write \/ Fence \/ Copy \/ Activate \/ Fail \/ Claim \/ Dispatch
        \/ UNCHANGED vars

Spec == Init /\ [][Next]_vars

SingleWriter == /\ Cardinality(writers) <= 1
                /\ writers = schedulers
                /\ ("new" \in writers) = (phase = "live")
                /\ ("old" \in writers) = (phase = "source")
NoLoss == IF phase \in {"live", "hold"} THEN committed = dst /\ src \subseteq dst
          ELSE committed = src /\ dst \subseteq src
NoReverse == dst \ src # {} => phase \in {"live", "hold"}
SingleDispatch == /\ deliveries \in 0..1
                  /\ pending = (deliveries = 0)
                  /\ (last = 0) = pending
                  /\ last <= epoch
                  /\ ~stale

===============================================================
