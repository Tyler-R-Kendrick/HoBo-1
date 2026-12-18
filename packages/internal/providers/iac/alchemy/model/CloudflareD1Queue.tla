-------------------------- MODULE CloudflareD1Queue --------------------------
EXTENDS Naturals, FiniteSets

Clients == {"a", "b"}
VARIABLES revision, replica, effects, phase, snapshot, response, observed, expected, lost
vars == <<revision, replica, effects, phase, snapshot, response, observed, expected, lost>>

Init ==
  /\ revision = 0 /\ replica = 0 /\ effects = 0 /\ lost = FALSE
  /\ phase = [c \in Clients |-> "idle"]
  /\ snapshot = [c \in Clients |-> 0]
  /\ response = [c \in Clients |-> "none"]
  /\ observed = [c \in Clients |-> 0]
  /\ expected = [c \in Clients |-> 0]

ReadRevision == revision

Read(c) ==
  /\ phase[c] = "idle"
  /\ IF ReadRevision = 0
        THEN /\ snapshot' = [snapshot EXCEPT ![c] = ReadRevision]
             /\ phase' = [phase EXCEPT ![c] = "writing"]
             /\ UNCHANGED response
        ELSE /\ phase' = [phase EXCEPT ![c] = "done"]
             /\ response' = [response EXCEPT ![c] = "committed"]
             /\ UNCHANGED snapshot
  /\ UNCHANGED <<revision, replica, effects, observed, expected, lost>>

Write(c) ==
  /\ phase[c] = "writing"
  /\ IF snapshot[c] = revision
        THEN /\ revision' = revision + 1 /\ effects' = effects + 1
             /\ response' \in {[response EXCEPT ![c] = "committed"],
                                [response EXCEPT ![c] = "unknown"]}
             /\ lost' = (lost \/ response'[c] = "unknown")
        ELSE /\ UNCHANGED <<revision, effects>>
             /\ response' = [response EXCEPT ![c] = "unknown"]
             /\ UNCHANGED lost
  /\ phase' = [phase EXCEPT ![c] = "done"]
  /\ UNCHANGED <<replica, snapshot, observed, expected>>

Recover(c) ==
  /\ phase[c] = "done"
  /\ observed' = [observed EXCEPT ![c] = ReadRevision]
  /\ expected' = [expected EXCEPT ![c] = revision]
  /\ phase' = [phase EXCEPT ![c] = "checked"]
  /\ UNCHANGED <<revision, replica, effects, snapshot, response, lost>>

Next == \E c \in Clients: Read(c) \/ Write(c) \/ Recover(c)
Spec == Init /\ [][Next]_vars
TypeOK ==
  /\ revision \in 0..2 /\ replica \in 0..2 /\ effects \in 0..2
  /\ phase \in [Clients -> {"idle", "writing", "done", "checked"}]
  /\ snapshot \in [Clients -> 0..2]
  /\ response \in [Clients -> {"none", "committed", "unknown"}]
  /\ observed \in [Clients -> 0..2] /\ expected \in [Clients -> 0..2]
  /\ lost \in BOOLEAN
OneCommit == effects <= 1
RecoveryReadsPrimary == \A c \in Clients: phase[c] = "checked" => observed[c] = expected[c]
NoUnknownAfterCommit == ~lost
=============================================================================
