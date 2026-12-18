----------------------------- MODULE MessagingOperationTimer -----------------------------
VARIABLES phase, operation, fault, dispatched, occupied, timedOut, outcome, expired, clockLate
vars == <<phase, operation, fault, dispatched, occupied, timedOut, outcome, expired, clockLate>>

Init == /\ phase = "preflight" /\ operation \in {"queue", "topic", "job", "schedule", "sqlite", "aws", "cloudflare"}
        /\ fault = "none" /\ dispatched = FALSE /\ occupied = TRUE
        /\ timedOut = FALSE /\ outcome = "pending" /\ expired = FALSE /\ clockLate = FALSE
SetupFailure == /\ phase = "preflight"
                /\ phase' = "done" /\ fault' = "setup"
                /\ occupied' = FALSE /\ outcome' = "unknown"
                /\ UNCHANGED <<operation, dispatched, timedOut, expired, clockLate>>
EarlyFire == /\ phase = "preflight"
             /\ phase' = "done" /\ fault' = "early"
             /\ occupied' = FALSE /\ outcome' = "unknown"
             /\ UNCHANGED <<operation, dispatched, timedOut, expired, clockLate>>
EarlyFireThenFailure == /\ phase = "preflight"
                        /\ phase' = "done" /\ fault' = "early-throw"
                        /\ occupied' = FALSE /\ outcome' = "unknown"
                        /\ UNCHANGED <<operation, dispatched, timedOut, expired, clockLate>>
Arm == /\ phase = "preflight" /\ phase' = "armed"
       /\ UNCHANGED <<operation, fault, dispatched, occupied, timedOut, outcome, expired, clockLate>>
ExpireBeforeDispatch == /\ phase = "armed" /\ ~expired /\ expired' = TRUE
                        /\ UNCHANGED <<phase, operation, fault, dispatched, occupied, timedOut, outcome, clockLate>>
ArmExpired == /\ phase = "armed" /\ expired /\ phase' = "done"
              /\ fault' = "elapsed" /\ occupied' = FALSE /\ outcome' = "unknown"
              /\ UNCHANGED <<operation, dispatched, timedOut, expired, clockLate>>
Dispatch == /\ phase = "armed" /\ ~expired /\ phase' = "inflight" /\ dispatched' = TRUE
            /\ UNCHANGED <<operation, fault, occupied, timedOut, outcome, expired, clockLate>>
Timeout == /\ phase = "inflight" /\ phase' = "timedout"
           /\ timedOut' = TRUE
           /\ outcome' = "unknown"
           /\ UNCHANGED <<operation, fault, dispatched, occupied, expired, clockLate>>
ExpireInFlight == /\ phase = "inflight" /\ ~clockLate /\ clockLate' = TRUE
                  /\ UNCHANGED <<phase, operation, fault, dispatched, occupied, timedOut, outcome, expired>>
Settle == /\ phase \in {"inflight", "timedout"} /\ (~clockLate \/ timedOut) /\ phase' = "done"
          /\ occupied' = FALSE
          /\ outcome' = IF timedOut THEN outcome ELSE "ok"
          /\ UNCHANGED <<operation, fault, dispatched, timedOut, expired, clockLate>>
LateSettle == /\ phase = "inflight" /\ clockLate /\ phase' = "done"
              /\ occupied' = FALSE /\ outcome' = "unknown"
              /\ UNCHANGED <<operation, fault, dispatched, timedOut, expired, clockLate>>
CancelFailure == /\ phase = "inflight" /\ ~clockLate /\ phase' = "done"
                 /\ fault' = "cancel" /\ occupied' = FALSE /\ outcome' = "ok"
                 /\ UNCHANGED <<operation, dispatched, timedOut, expired, clockLate>>
Next == SetupFailure \/ EarlyFire \/ EarlyFireThenFailure \/ Arm \/ ExpireBeforeDispatch \/ ArmExpired \/ Dispatch \/ Timeout \/ ExpireInFlight \/ Settle \/ LateSettle \/ CancelFailure
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in {"preflight", "armed", "inflight", "timedout", "done"}
          /\ operation \in {"queue", "topic", "job", "schedule", "sqlite", "aws", "cloudflare"} /\ fault \in {"none", "setup", "early", "early-throw", "elapsed", "cancel"}
          /\ dispatched \in BOOLEAN /\ occupied \in BOOLEAN /\ timedOut \in BOOLEAN /\ expired \in BOOLEAN /\ clockLate \in BOOLEAN
          /\ outcome \in {"pending", "unavailable", "unknown", "ok"}
PreflightSafe == /\ (fault \in {"setup", "early", "early-throw", "elapsed"} => ~dispatched /\ ~occupied /\ outcome = "unknown")
                 /\ (expired => ~dispatched)
CancelSafe == fault = "cancel" => dispatched /\ ~occupied /\ outcome = "ok"
TimeoutRetainsCapacity == phase = "timedout" => occupied
TimeoutMutationUnknown == timedOut => outcome = "unknown"
LateOutcomeSafe == (clockLate /\ phase = "done") => outcome = "unknown"
WitnessLate == ~(clockLate /\ phase = "done")
WitnessCloudflare == operation # "cloudflare"
WitnessAws == operation # "aws"
WitnessSetupFailure == fault # "setup"
WitnessEarlyFire == fault # "early"
WitnessEarlyFireThenFailure == fault # "early-throw"
WitnessArmExpired == fault # "elapsed"
WitnessCancelFailure == fault # "cancel"
WitnessTimeout == ~timedOut
WitnessQueue == operation # "queue"
WitnessTopic == operation # "topic"
WitnessJob == operation # "job"
WitnessSchedule == operation # "schedule"
WitnessSqlite == operation # "sqlite"
=============================================================================
