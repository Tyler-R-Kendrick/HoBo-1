------------------------- MODULE SchedulerOutcome -------------------------
EXTENDS Naturals
VARIABLES phase, effect, disclosure, authorized, kind, clockFailedBeforeDispatch, clockFailedAfterDispatch, clockKind
vars == <<phase, effect, disclosure, authorized, kind, clockFailedBeforeDispatch, clockFailedAfterDispatch, clockKind>>
Init == /\ phase = "ready" /\ effect = "none" /\ disclosure = "none"
        /\ authorized \in BOOLEAN /\ kind \in {"interval", "expression", "job"}
        /\ clockFailedBeforeDispatch = FALSE /\ clockFailedAfterDispatch = FALSE
        /\ clockKind \in {"throw", "nonfinite", "backwards"}
CheckGrant == /\ phase = "ready" /\ authorized /\ phase' = "checked"
              /\ UNCHANGED <<effect, disclosure, authorized, kind, clockFailedBeforeDispatch, clockFailedAfterDispatch, clockKind>>
Admit == /\ phase = "checked" /\ authorized /\ phase' = "dispatched"
         /\ UNCHANGED <<effect, disclosure, authorized, kind, clockFailedBeforeDispatch, clockFailedAfterDispatch, clockKind>>
DenyBeforeDispatch == /\ phase \in {"ready", "checked"} /\ ~authorized
                      /\ phase' = "closed" /\ disclosure' = "denied"
                      /\ UNCHANGED <<effect, authorized, kind, clockFailedBeforeDispatch, clockFailedAfterDispatch, clockKind>>
ClockFailureBeforeDispatch == /\ phase \in {"ready", "checked"} /\ authorized
                              /\ phase' = "closed" /\ disclosure' = "unknown"
                              /\ clockFailedBeforeDispatch' = TRUE
                              /\ UNCHANGED <<effect, authorized, kind, clockFailedAfterDispatch, clockKind>>
Commit == /\ phase \in {"dispatched", "uncertain"} /\ effect = "none"
          /\ effect' = "committed" /\ UNCHANGED <<phase, disclosure, authorized, kind, clockFailedBeforeDispatch, clockFailedAfterDispatch, clockKind>>
Reject == /\ phase = "dispatched" /\ effect = "none" /\ authorized
          /\ phase' = "closed" /\ effect' = effect /\ disclosure' = "denied"
          /\ UNCHANGED <<authorized, kind, clockFailedBeforeDispatch, clockFailedAfterDispatch, clockKind>>
Reply == /\ phase = "dispatched" /\ effect = "committed" /\ authorized
         /\ phase' = "closed" /\ disclosure' = "ok"
         /\ UNCHANGED <<effect, authorized, kind, clockFailedBeforeDispatch, clockFailedAfterDispatch, clockKind>>
Timeout == /\ phase = "dispatched" /\ phase' = "uncertain"
           /\ disclosure' = "unknown" /\ UNCHANGED <<effect, authorized, kind, clockFailedBeforeDispatch, clockFailedAfterDispatch, clockKind>>
ClockFailureAfterDispatch == /\ phase = "dispatched" /\ phase' = "uncertain"
                             /\ disclosure' = "unknown" /\ clockFailedAfterDispatch' = TRUE
                             /\ UNCHANGED <<effect, authorized, kind, clockFailedBeforeDispatch, clockKind>>
Revoke == /\ phase \in {"checked", "dispatched"} /\ authorized /\ authorized' = FALSE
          /\ UNCHANGED <<phase, effect, disclosure, kind, clockFailedBeforeDispatch, clockFailedAfterDispatch, clockKind>>
Spec == Init /\ [][CheckGrant \/ Admit \/ DenyBeforeDispatch \/ ClockFailureBeforeDispatch \/ Commit \/ Reject \/ Reply \/ Timeout \/ ClockFailureAfterDispatch \/ Revoke]_vars
TypeOK == /\ phase \in {"ready", "checked", "dispatched", "uncertain", "closed"}
          /\ effect \in {"none", "committed", "rejected"}
          /\ disclosure \in {"none", "ok", "denied", "unknown"}
          /\ authorized \in BOOLEAN /\ kind \in {"interval", "expression", "job"}
          /\ clockFailedBeforeDispatch \in BOOLEAN /\ clockFailedAfterDispatch \in BOOLEAN
          /\ clockKind \in {"throw", "nonfinite", "backwards"}
PreDispatchDenial == (phase = "closed" /\ ~authorized /\ effect = "none") => disclosure = "denied"
NoFalseSuccess == disclosure = "ok" => effect = "committed"
NoFalseDenial == disclosure = "denied" => effect # "committed"
NoUnauthorizedSuccess == disclosure = "ok" => authorized
TimeoutIsUnknown == phase = "uncertain" => disclosure = "unknown"
NoEffectAfterClockFailure == clockFailedBeforeDispatch => effect = "none"
ClockFailureAfterIsUnknown == clockFailedAfterDispatch => disclosure = "unknown"
WitnessClockFailureAfter == ~clockFailedAfterDispatch
WitnessClockThrowBefore == ~(clockFailedBeforeDispatch /\ clockKind = "throw")
WitnessClockNonfiniteBefore == ~(clockFailedBeforeDispatch /\ clockKind = "nonfinite")
WitnessClockBackwardsBefore == ~(clockFailedBeforeDispatch /\ clockKind = "backwards")
WitnessClockThrowAfter == ~(clockFailedAfterDispatch /\ clockKind = "throw")
WitnessClockNonfiniteAfter == ~(clockFailedAfterDispatch /\ clockKind = "nonfinite")
WitnessClockBackwardsAfter == ~(clockFailedAfterDispatch /\ clockKind = "backwards")
WitnessClockFailure == ~clockFailedBeforeDispatch
WitnessWithdrawnBeforeDispatch == ~(phase = "checked" /\ ~authorized)
WitnessCommittedUnknown == ~(phase = "uncertain" /\ effect = "committed")
WitnessDenied == ~(disclosure = "denied")
WitnessSuccess == ~(disclosure = "ok")
=============================================================================
