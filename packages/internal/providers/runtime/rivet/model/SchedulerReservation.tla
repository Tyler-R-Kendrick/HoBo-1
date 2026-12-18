----------------------- MODULE SchedulerReservation -----------------------
EXTENDS Naturals, FiniteSets
CONSTANT Requests
VARIABLES spec, reservation, phase, attempts, native, origin, result
vars == <<spec, reservation, phase, attempts, native, origin, result>>
Init == /\ spec \in [Requests -> {"short", "long", "cron"}] /\ reservation = "none"
        /\ phase = [r \in Requests |-> "new"] /\ attempts = 0
        /\ native \in {"none", "short", "long", "cron"}
        /\ origin = IF native = "none" THEN "none" ELSE "foreign"
        /\ result = [r \in Requests |-> "none"]
Claim(r) == /\ phase[r] = "new"
            /\ IF reservation = "none"
               THEN /\ reservation' = spec[r] /\ phase' = [phase EXCEPT ![r] = "owner"]
                    /\ UNCHANGED result
               ELSE IF reservation = spec[r]
                    THEN /\ phase' = [phase EXCEPT ![r] = "observer"]
                         /\ UNCHANGED <<reservation, result>>
                    ELSE /\ phase' = [phase EXCEPT ![r] = "done"]
                         /\ result' = [result EXCEPT ![r] = "conflict"]
                         /\ UNCHANGED reservation
            /\ UNCHANGED <<spec, attempts, native, origin>>
Attempt(r) == /\ phase[r] \in {"owner", "inflight"} /\ attempts < 2
              /\ attempts = 0
              /\ native = "none"
              /\ attempts' = attempts + 1 /\ phase' = [phase EXCEPT ![r] = "inflight"]
              /\ UNCHANGED <<spec, reservation, native, origin, result>>
Commit == /\ attempts > 0 /\ native = "none" /\ native' = reservation
          /\ origin' = "ours"
          /\ UNCHANGED <<spec, reservation, phase, attempts, result>>
Accept(r) == /\ phase[r] \in {"inflight", "observer"} /\ native = spec[r] /\ origin = "ours"
             /\ phase' = [phase EXCEPT ![r] = "done"]
             /\ result' = [result EXCEPT ![r] = "ok"]
             /\ UNCHANGED <<spec, reservation, attempts, native, origin>>
Uncertain(r) == /\ phase[r] \in {"owner", "inflight", "observer"}
                /\ phase' = [phase EXCEPT ![r] = "done"]
                /\ result' = [result EXCEPT ![r] = "unknown"]
                /\ UNCHANGED <<spec, reservation, attempts, native, origin>>
Spec == Init /\ [][(\E r \in Requests: Claim(r) \/ Attempt(r) \/ Accept(r) \/ Uncertain(r)) \/ Commit]_vars
TypeOK == /\ spec \in [Requests -> {"short", "long", "cron"}] /\ reservation \in {"short", "long", "cron", "none"}
          /\ native \in {"short", "long", "cron", "none"} /\ attempts \in 0..2
          /\ origin \in {"none", "ours", "foreign"}
          /\ phase \in [Requests -> {"new", "owner", "observer", "inflight", "done"}]
          /\ result \in [Requests -> {"none", "ok", "conflict", "unknown"}]
AtMostOneAttempt == attempts <= 1
NativeMatchesReservation == origin = "ours" => native = reservation
NoFalseSuccess == \A r \in Requests: result[r] = "ok" => native = spec[r] /\ origin = "ours"
NoFalseConflict == \A r \in Requests: result[r] = "conflict" => reservation # spec[r]
WitnessLostCommit == ~(origin = "ours" /\ \E r \in Requests: result[r] = "unknown")
WitnessConflict == ~(\E r \in Requests: result[r] = "conflict")
WitnessCrossKindConflict == ~(\E r \in Requests: spec[r] = "cron" /\ reservation \in {"short", "long"} /\ result[r] = "conflict")
WitnessReplay == ~(\E r \in Requests: phase[r] = "observer" /\ native = spec[r] /\ origin = "ours")
WitnessForeign == ~(origin = "foreign" /\ \E r \in Requests: result[r] = "unknown")
=============================================================================
