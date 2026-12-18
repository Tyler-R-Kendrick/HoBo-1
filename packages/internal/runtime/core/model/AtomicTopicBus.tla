-------------------------- MODULE AtomicTopicBus --------------------------
EXTENDS Naturals

Declared == {"orders", "dead"}
Requests == Declared \cup {"other"}
VARIABLES request, selected, effect, phase
vars == <<request, selected, effect, phase>>

Init ==
  /\ request \in Requests
  /\ selected = "none" /\ effect = "none" /\ phase = "ready"

Route ==
  /\ phase = "ready"
  /\ selected' = IF request \in Declared THEN request ELSE "orders"
  /\ phase' = "routed"
  /\ UNCHANGED <<request, effect>>

Dispatch ==
  /\ phase = "routed"
  /\ effect' = IF request = selected /\ request \in Declared THEN selected ELSE "none"
  /\ phase' = "done"
  /\ UNCHANGED <<request, selected>>

Next == Route \/ Dispatch
Spec == Init /\ [][Next]_vars
TypeOK == /\ request \in Requests /\ selected \in Declared \cup {"none"}
          /\ effect \in Declared \cup {"none"} /\ phase \in {"ready", "routed", "done"}
NoCrossTopicEffect == effect # "none" => effect = request /\ request \in Declared
DeclaredTopicRouted == phase = "done" /\ request \in Declared => effect = request
NoDeclaredEffect == effect = "none"
=============================================================================
