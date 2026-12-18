--------------------------- MODULE DerivedLifetimes ---------------------------
EXTENDS Integers, FiniteSets
CONSTANTS Sources, Keys, Ttl, Skew, Capacity, MaxTime,
          CapAtSource, CascadeShortening, EvictWhenFull, RefuseFutureStamps
VARIABLES now, sourceExpiry, sourceStamp, cache
vars == <<now, sourceExpiry, sourceStamp, cache>>
Min(a, b) == IF a < b THEN a ELSE b
Fresh(stamp, at) == /\ at - stamp < Ttl
                    /\ (~RefuseFutureStamps \/ stamp - at <= Skew)
DerivedExpiry(at, source) ==
  IF CapAtSource THEN Min(at + Ttl, sourceExpiry[source]) ELSE at + Ttl
Init == /\ now = 0
        /\ sourceExpiry \in [Sources -> 1..MaxTime]
        /\ sourceStamp \in [Sources -> 0..(MaxTime + Skew + 1)]
        /\ cache = {}
Advance == /\ now < MaxTime /\ now' = now + 1
           /\ cache' = {e \in cache : e.expiry > now + 1}
           /\ UNCHANGED <<sourceExpiry, sourceStamp>>
Oldest(entries) == CHOOSE e \in entries : \A f \in entries : e.expiry <= f.expiry
Derive(k, s) ==
  /\ now < sourceExpiry[s]
  /\ Fresh(sourceStamp[s], now)
  /\ ~\E e \in cache : e.key = k
  /\ LET entry == [key |-> k, source |-> s, ahead |-> sourceStamp[s] - now,
                   expiry |-> DerivedExpiry(now, s)]
         room == IF EvictWhenFull /\ Cardinality(cache) >= Capacity
                 THEN cache \ {Oldest(cache)}
                 ELSE cache
     IN cache' = room \cup {entry}
  /\ UNCHANGED <<now, sourceExpiry, sourceStamp>>
Shorten(s) ==
  /\ sourceExpiry[s] > now
  /\ sourceExpiry' = [sourceExpiry EXCEPT ![s] = now]
  /\ cache' = IF CascadeShortening
              THEN {IF e.source = s THEN [e EXCEPT !.expiry = Min(e.expiry, now)] ELSE e : e \in cache}
              ELSE cache
  /\ UNCHANGED <<now, sourceStamp>>
Done == now = MaxTime /\ UNCHANGED vars
Next == \/ Advance
        \/ Done
        \/ \E k \in Keys, s \in Sources : Derive(k, s)
        \/ \E s \in Sources : Shorten(s)
Spec == Init /\ [][Next]_vars
TypeOK == /\ now \in 0..MaxTime
          /\ sourceExpiry \in [Sources -> 0..MaxTime]
          /\ \A e \in cache : e.key \in Keys /\ e.source \in Sources
DerivedWithinSource == \A e \in cache : e.expiry <= sourceExpiry[e.source]
CacheBounded == Cardinality(cache) <= Capacity
NoFutureDerivation == \A e \in cache : e.ahead <= Skew
=============================================================================
