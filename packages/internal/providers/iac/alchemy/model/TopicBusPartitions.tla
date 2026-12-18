------------------------- MODULE TopicBusPartitions -------------------------
EXTENDS Naturals

Topics == {"a", "b", "c", "d"}
Group(t) == IF t \in {"a", "b"} THEN 1 ELSE 2
Owner(t) == IF Group(t) = 1 THEN "a" ELSE "c"
VARIABLES routes, subscriptions
vars == <<routes, subscriptions>>

Init == /\ routes = [t \in Topics |-> 0] /\ subscriptions = {}
Assign(t) ==
  /\ routes[t] = 0
  /\ (t = Owner(t) \/ routes[Owner(t)] # 0)
  /\ routes' = [routes EXCEPT ![t] = Group(t)]
  /\ UNCHANGED subscriptions
Subscribe(t, d) ==
  /\ t # d /\ routes[t] # 0 /\ routes[d] # 0
  /\ Group(t) = Group(d)
  /\ subscriptions' = subscriptions \cup {<<t, d>>}
  /\ UNCHANGED routes
Next == (\E t \in Topics: Assign(t)) \/ (\E t, d \in Topics: Subscribe(t, d))
Spec == Init /\ [][Next]_vars

TypeOK == /\ routes \in [Topics -> 0..2] /\ subscriptions \subseteq (Topics \X Topics)
NoCrossBus == \A t \in Topics: routes[t] = 0 \/ routes[t] = Group(t)
SharedBus == \A t, u \in Topics:
  (routes[t] # 0 /\ routes[u] # 0 /\ Group(t) = Group(u)) => routes[t] = routes[u]
OwnerFirst == \A t \in Topics: routes[t] # 0 => routes[Owner(t)] # 0
NoCrossDeadLetter == \A pair \in subscriptions: Group(pair[1]) = Group(pair[2])
NeverComplete == \E t \in Topics: routes[t] = 0
NeverSubscribed == subscriptions = {}
=============================================================================
