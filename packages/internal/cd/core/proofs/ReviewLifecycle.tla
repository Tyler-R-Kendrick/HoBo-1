-------------------- MODULE ReviewLifecycle --------------------
EXTENDS Integers, FiniteSets, TLC
VARIABLES allocated, ready, current, draining, closed, rollout, approved, route, elapsed, configured, applied
vars == <<allocated, ready, current, draining, closed, rollout, approved, route, elapsed, configured, applied>>
Items == {1,2,3}
Owner(i) == IF i = 3 THEN 2 ELSE 1
Cost(i) == IF i=3 THEN 2 ELSE 1
Total == Cardinality(allocated \cap {1,2}) + IF 3 \in allocated THEN 2 ELSE 0
Siblings(i) == {j \in Items : Owner(j)=Owner(i)}
Launch(i) ==
 /\ i \notin allocated
 /\ Owner(i) \notin closed
 /\ Total+Cost(i)<=3
 /\ allocated'=allocated \cup {i}
 /\ UNCHANGED <<ready, current, draining, closed>>
Ready(i) ==
 /\ i \in (allocated \ draining)
 /\ ready'=ready \cup {i}
 /\ UNCHANGED <<allocated,current,draining,closed>>
Publish(i) ==
 /\ i \in (ready \ draining)
 /\ current'=(current \ Siblings(i)) \cup {i}
 /\ draining'=draining \cup ((current \cap Siblings(i)) \ {i})
 /\ UNCHANGED <<allocated,ready,closed>>
Retire(S) ==
 /\ current'=current \ S
 /\ draining'=draining \cup (allocated \cap S)
 /\ UNCHANGED <<allocated,ready>>
Close(i) ==
 /\ Retire(Siblings(i))
 /\ closed'=closed \cup {Owner(i)}
Expire(i) ==
 /\ Retire({i})
 /\ UNCHANGED closed
Released(i) ==
 /\ i \in draining
 /\ allocated'=allocated \ {i}
 /\ ready'=ready \ {i}
 /\ draining'=draining \ {i}
 /\ UNCHANGED <<current,closed>>
Preview ==
 /\ \E i \in Items : Launch(i) \/ Ready(i) \/ Publish(i) \/ Close(i) \/ Expire(i) \/ Released(i)
 /\ UNCHANGED <<rollout,approved,route,elapsed,configured,applied>>
Configure ==
 /\ configured' \in {0,1,2}
 /\ UNCHANGED <<rollout,approved,route,elapsed,applied>>
Approve ==
 /\ rollout="held"
 /\ configured # 0
 /\ current#{}
 /\ approved'=configured
 /\ UNCHANGED <<rollout,route,elapsed,configured,applied>>
Admit ==
 /\ rollout="held"
 /\ current#{}
 /\ approved # 0
 /\ configured=approved
 /\ applied'=configured
 /\ rollout'="canary"
 /\ route'="reviewed"
 /\ UNCHANGED <<elapsed,approved,configured>>
Healthy ==
 /\ rollout="canary"
 /\ rollout'="healthy"
 /\ UNCHANGED <<route,approved,elapsed,configured,applied>>
Wait ==
 /\ rollout="canary"
 /\ elapsed<2
 /\ elapsed'=elapsed+1
 /\ UNCHANGED <<route,approved,rollout,configured,applied>>
Fail ==
 /\ rollout="canary"
 /\ rollout'="restored"
 /\ route'="prior"
 /\ elapsed'=elapsed+1
 /\ UNCHANGED <<approved,configured,applied>>
Deliver ==
 /\ Configure \/ Approve \/ Admit \/ Healthy \/ Wait \/ Fail
 /\ UNCHANGED <<allocated,ready,current,draining,closed>>
Init ==
 /\ allocated={} /\ ready={} /\ current={} /\ draining={} /\ closed={}
 /\ rollout="held" /\ approved=0 /\ configured=0 /\ applied=0 /\ route="prior" /\ elapsed=0
Next == Preview \/ Deliver
Safe ==
 /\ Total<=3
 /\ current \subseteq (ready \ draining)
 /\ ready \subseteq allocated /\ draining \subseteq allocated
 /\ \A i \in Items: Cardinality(current \cap Siblings(i))<=1
 /\ \A i \in current: Owner(i) \notin closed
 /\ route="reviewed" => (approved # 0 /\ applied=approved)
 /\ rollout="restored" => (route="prior" /\ elapsed<=3)
================================================================
