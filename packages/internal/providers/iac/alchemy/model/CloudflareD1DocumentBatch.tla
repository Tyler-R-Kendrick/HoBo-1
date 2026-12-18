---------------------- MODULE CloudflareD1DocumentBatch ----------------------
EXTENDS Naturals

VARIABLES first, second, phase, authority, response, disclosed, committed
vars == <<first, second, phase, authority, response, disclosed, committed>>

Init ==
  /\ first = FALSE /\ second = FALSE /\ phase = "ready"
  /\ authority = TRUE /\ response = "none" /\ disclosed = FALSE
  /\ committed = FALSE

Dispatch ==
  /\ phase = "ready" /\ authority
  /\ phase' = "sent"
  /\ UNCHANGED <<first, second, authority, response, disclosed, committed>>

Deny ==
  /\ phase = "ready" /\ ~authority
  /\ phase' = "done" /\ response' = "denied"
  /\ UNCHANGED <<first, second, authority, disclosed, committed>>

Commit ==
  /\ phase = "sent"
  /\ first' = TRUE /\ second' = TRUE /\ committed' = TRUE
  /\ phase' = "reply"
  /\ UNCHANGED <<authority, response, disclosed>>

Abort ==
  /\ phase = "sent"
  /\ phase' = "done" /\ response' = "unknown"
  /\ UNCHANGED <<first, second, authority, disclosed, committed>>

Reply ==
  /\ phase = "reply"
  /\ response' \in IF authority THEN {"committed", "unknown"} ELSE {"unknown"}
  /\ disclosed' = (response' = "committed")
  /\ phase' = "done"
  /\ UNCHANGED <<first, second, authority, committed>>

Revoke ==
  /\ authority
  /\ authority' = FALSE
  /\ UNCHANGED <<first, second, phase, response, disclosed, committed>>

Next == Dispatch \/ Deny \/ Commit \/ Abort \/ Reply \/ Revoke
Spec == Init /\ [][Next]_vars
TypeOK == /\ first \in BOOLEAN /\ second \in BOOLEAN /\ authority \in BOOLEAN
          /\ disclosed \in BOOLEAN /\ committed \in BOOLEAN
          /\ phase \in {"ready", "sent", "reply", "done"}
          /\ response \in {"none", "denied", "unknown", "committed"}
AtomicBatch == first = second
DeniedHasNoEffects == response = "denied" => ~first /\ ~second
DisclosureMatchesCommit == disclosed => committed
NoLostCommittedReply == ~(committed /\ response = "unknown")
=============================================================================
