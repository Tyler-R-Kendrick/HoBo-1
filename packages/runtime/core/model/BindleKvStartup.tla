---------------------------- MODULE BindleKvStartup ----------------------------
EXTENDS Naturals
VARIABLES start, active, occupied, dispatchedAfterFailure, disclosedAfterFailure, value, armed, invoked, revoked, lateFired
vars == <<start, active, occupied, dispatchedAfterFailure, disclosedAfterFailure, value, armed, invoked, revoked, lateFired>>
Init == /\ start = "idle" /\ active = TRUE /\ occupied = FALSE
        /\ dispatchedAfterFailure = FALSE /\ disclosedAfterFailure = FALSE /\ value = FALSE
        /\ armed = FALSE /\ invoked = FALSE /\ revoked = FALSE /\ lateFired = FALSE
Begin == /\ start = "idle" /\ active /\ ~occupied /\ start' = "arming"
         /\ UNCHANGED <<active, occupied, dispatchedAfterFailure, disclosedAfterFailure, value, armed, invoked, revoked, lateFired>>
Arm == /\ start = "arming" /\ active /\ start' = "pending" /\ armed' = TRUE
       /\ UNCHANGED <<active, occupied, dispatchedAfterFailure, disclosedAfterFailure, value, invoked, revoked, lateFired>>
ArmFail == /\ start = "arming" /\ start' = "unknown" /\ active' = FALSE
           /\ UNCHANGED <<occupied, dispatchedAfterFailure, disclosedAfterFailure, value, armed, invoked, revoked, lateFired>>
Invoke == /\ start = "pending" /\ active /\ ~invoked /\ invoked' = TRUE
          /\ UNCHANGED <<start, active, occupied, dispatchedAfterFailure, disclosedAfterFailure, value, armed, revoked, lateFired>>
Dispatch == /\ active /\ ~occupied /\ occupied' = TRUE
            /\ dispatchedAfterFailure' = dispatchedAfterFailure \/ start = "unknown"
            /\ UNCHANGED <<start, active, disclosedAfterFailure, value, armed, invoked, revoked, lateFired>>
Settle == /\ occupied /\ occupied' = FALSE
          /\ disclosedAfterFailure' = disclosedAfterFailure \/ (active /\ start = "unknown")
          /\ UNCHANGED <<start, active, dispatchedAfterFailure, value, armed, invoked, revoked, lateFired>>
Complete == /\ start = "pending" /\ active /\ invoked /\ ~occupied
            /\ start' = "started" /\ value' = TRUE
            /\ UNCHANGED <<active, occupied, dispatchedAfterFailure, disclosedAfterFailure, armed, invoked, revoked, lateFired>>
Fail == /\ start = "pending" /\ start' = "unknown" /\ active' = FALSE
        /\ UNCHANGED <<occupied, dispatchedAfterFailure, disclosedAfterFailure, value, armed, invoked, revoked, lateFired>>
Revoke == /\ active /\ active' = FALSE /\ revoked' = TRUE
          /\ UNCHANGED <<start, occupied, dispatchedAfterFailure, disclosedAfterFailure, value, armed, invoked, lateFired>>
LateTimer == /\ start = "started" /\ armed /\ ~lateFired /\ lateFired' = TRUE
             /\ UNCHANGED <<start, active, occupied, dispatchedAfterFailure, disclosedAfterFailure, value, armed, invoked, revoked>>
Next == Begin \/ Arm \/ ArmFail \/ Invoke \/ Dispatch \/ Settle \/ Complete \/ Fail \/ Revoke \/ LateTimer
Spec == Init /\ [][Next]_vars
TypeOK == /\ start \in {"idle", "arming", "pending", "started", "unknown"}
          /\ active \in BOOLEAN /\ occupied \in BOOLEAN /\ value \in BOOLEAN
          /\ armed \in BOOLEAN /\ invoked \in BOOLEAN /\ revoked \in BOOLEAN /\ lateFired \in BOOLEAN
          /\ dispatchedAfterFailure \in BOOLEAN /\ disclosedAfterFailure \in BOOLEAN
FailureFences == start = "unknown" => ~active
NoUnarmedStart == invoked => armed
NoLateDispatch == ~dispatchedAfterFailure
NoLateDisclosure == ~disclosedAfterFailure
LateTimerPreservesHost == lateFired /\ ~revoked => active
StartedOnlyCompleted == value => start = "started"
WitnessStarted == ~value
WitnessFailure == start # "unknown"
WitnessArmFailure == ~(start = "unknown" /\ ~armed)
WitnessLateTimer == ~lateFired
=============================================================================
