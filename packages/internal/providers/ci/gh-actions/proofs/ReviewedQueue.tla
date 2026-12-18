-------------------------- MODULE ReviewedQueue --------------------------
EXTENDS Naturals, FiniteSets
VARIABLES epoch, pending, started, finished, duplicates, acknowledged, result
vars == <<epoch, pending, started, finished, duplicates, acknowledged, result>>
Tokens == 1..3
Init == /\ epoch = 0 /\ pending = {} /\ started = {}
        /\ finished = {} /\ duplicates = {} /\ acknowledged = 0 /\ result = 0
Claim == /\ acknowledged = 0 /\ epoch < 3
         /\ epoch' = epoch + 1
         /\ pending' = pending \cup {epoch + 1}
         /\ UNCHANGED <<started, finished, duplicates, acknowledged, result>>
Dispatch(t) == /\ t \in pending
               /\ pending' = pending \ {t}
               /\ IF started = {}
                     THEN /\ started' = {t} /\ UNCHANGED duplicates
                     ELSE /\ duplicates' = duplicates \cup {t} /\ UNCHANGED started
               /\ UNCHANGED <<epoch, finished, acknowledged, result>>
Complete(t) == /\ t \in started \ finished
               /\ finished' = finished \cup {t}
               /\ UNCHANGED <<epoch,pending,started,duplicates,acknowledged,result>>
Ack(t) == /\ acknowledged = 0 /\ t = epoch
          /\ t \in finished \cup duplicates
          /\ acknowledged' = t
          /\ result' = IF t \in finished THEN t ELSE 0
          /\ UNCHANGED <<epoch,pending,started,finished,duplicates>>
Next == Claim \/ (\E t \in Tokens : Dispatch(t) \/ Complete(t) \/ Ack(t))
Spec == Init /\ [][Next]_vars
Unique == Cardinality(started) <= 1 /\ finished \subseteq started
Fenced == acknowledged = 0 \/ acknowledged = epoch
Receipt == result = 0 \/ (result = epoch /\ result \in finished)
============================================================================
