----------------------- MODULE CloudflareD1DocumentInit -----------------------
EXTENDS Naturals

VARIABLES pending, ready, applied, authority, response, phase, started
vars == <<pending, ready, applied, authority, response, phase, started>>

Init == /\ pending = FALSE /\ ready = FALSE /\ applied = FALSE
        /\ authority = TRUE /\ response = "none" /\ phase = "idle" /\ started = 0

Dispatch ==
  /\ phase = "idle" /\ ~pending /\ authority
  /\ phase' = "waiting" /\ pending' = TRUE /\ started' = started + 1
  /\ UNCHANGED <<ready, applied, authority, response>>

Deny ==
  /\ phase = "idle" /\ ~authority
  /\ phase' = "done" /\ response' = "denied"
  /\ UNCHANGED <<pending, ready, applied, authority, started>>

Commit ==
  /\ pending /\ phase \in {"waiting", "timedout"}
  /\ pending' = FALSE /\ applied' = TRUE
  /\ phase' = IF phase = "waiting" THEN "disclose" ELSE "done"
  /\ UNCHANGED <<ready, authority, response, started>>

Timeout ==
  /\ phase = "waiting" /\ pending
  /\ phase' = "timedout" /\ response' = "unknown"
  /\ UNCHANGED <<pending, ready, applied, authority, started>>

Disclose ==
  /\ phase = "disclose"
  /\ ready' = authority /\ response' = IF authority THEN "ready" ELSE "unknown"
  /\ phase' = "done"
  /\ UNCHANGED <<pending, applied, authority, started>>

Revoke ==
  /\ authority /\ authority' = FALSE
  /\ UNCHANGED <<pending, ready, applied, response, phase, started>>

Next == Dispatch \/ Deny \/ Commit \/ Timeout \/ Disclose \/ Revoke
Spec == Init /\ [][Next]_vars
TypeOK == /\ pending \in BOOLEAN /\ ready \in BOOLEAN /\ applied \in BOOLEAN
          /\ authority \in BOOLEAN /\ started \in 0..1
          /\ phase \in {"idle", "waiting", "timedout", "disclose", "done"}
          /\ response \in {"none", "denied", "unknown", "ready"}
ReadyAfterDisclosure == ready => applied /\ response = "ready"
DeniedHasNoEffect == response = "denied" => ~applied
TimedOutStillPending == phase = "timedout" => pending
NoLateCommit == ~(response = "unknown" /\ applied)
=============================================================================
