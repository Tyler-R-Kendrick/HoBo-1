------------------------ MODULE WebSocketConnect ------------------------
EXTENDS Naturals
VARIABLES phase, authorized, reserved, dispatched, opened, handle, closed, result
vars == <<phase, authorized, reserved, dispatched, opened, handle, closed, result>>
Init == /\ phase = "idle" /\ authorized \in BOOLEAN /\ reserved = FALSE
        /\ dispatched = FALSE /\ opened = FALSE /\ handle = FALSE /\ closed = FALSE
        /\ result = "pending"
Deny == /\ phase = "idle" /\ ~authorized /\ phase' = "done" /\ result' = "forbidden"
        /\ UNCHANGED <<authorized, reserved, dispatched, opened, handle, closed>>
Dispatch == /\ phase = "idle" /\ authorized /\ phase' = "connecting"
            /\ reserved' = TRUE /\ dispatched' = TRUE
            /\ UNCHANGED <<authorized, opened, handle, closed, result>>
Open == /\ phase = "connecting" /\ authorized /\ phase' = "connected" /\ opened' = TRUE
        /\ handle' = TRUE /\ result' = "connected"
        /\ UNCHANGED <<authorized, reserved, dispatched, closed>>
Timeout == /\ phase = "connecting" /\ phase' = "unknown" /\ result' = "unknown"
           /\ UNCHANGED <<authorized, reserved, dispatched, opened, handle, closed>>
Revoke == /\ phase = "connecting" /\ authorized /\ authorized' = FALSE
          /\ UNCHANGED <<phase, reserved, dispatched, opened, handle, closed, result>>
FailRevoked == /\ phase = "connecting" /\ ~authorized
               /\ phase' = "unknown" /\ result' = "unknown"
               /\ UNCHANGED <<authorized, reserved, dispatched, opened, handle, closed>>
LateOpen == /\ phase = "unknown" /\ ~opened /\ opened' = TRUE
            /\ UNCHANGED <<phase, authorized, reserved, dispatched, handle, closed, result>>
ObserveClosed == /\ phase \in {"connecting", "connected", "unknown"}
                 /\ phase' = "done" /\ closed' = TRUE /\ reserved' = FALSE
                 /\ result' = IF result = "pending" THEN "unknown" ELSE result
                 /\ UNCHANGED <<authorized, dispatched, opened, handle>>
Spec == Init /\ [][Deny \/ Dispatch \/ Open \/ Timeout \/ Revoke \/ FailRevoked \/ LateOpen \/ ObserveClosed]_vars
TypeOK == /\ phase \in {"idle", "connecting", "connected", "unknown", "done"}
          /\ authorized \in BOOLEAN /\ reserved \in BOOLEAN /\ dispatched \in BOOLEAN
          /\ opened \in BOOLEAN /\ handle \in BOOLEAN /\ closed \in BOOLEAN
          /\ result \in {"pending", "forbidden", "connected", "unknown"}
DeniedBeforeDispatch == result = "forbidden" => ~dispatched
HandleRequiresOpen == handle => opened /\ authorized /\ dispatched
UnknownHoldsCapacity == phase = "unknown" => reserved /\ ~handle
NoReleaseBeforeClose == dispatched /\ ~closed => reserved
WitnessLateOpen == ~(phase = "unknown" /\ opened /\ ~handle)
WitnessConnection == ~(result = "connected")
WitnessRevoked == ~(phase = "unknown" /\ ~authorized /\ reserved)
=============================================================================
