------------------------- MODULE AtomicTopicJournal -------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Writers
VARIABLES phase, revision, readRevision, snapshot, records, acknowledged, outcome
vars == <<phase, revision, readRevision, snapshot, records, acknowledged, outcome>>
Init ==
  /\ phase = [p \in Writers |-> "waiting"]
  /\ revision = 0 /\ readRevision = [p \in Writers |-> 0]
  /\ snapshot = [p \in Writers |-> {}]
  /\ records = {} /\ acknowledged = {} /\ outcome = [p \in Writers |-> "none"]
Read(p) ==
  /\ phase[p] = "waiting"
  /\ phase' = [phase EXCEPT ![p] = "read"]
  /\ readRevision' = [readRevision EXCEPT ![p] = revision]
  /\ snapshot' = [snapshot EXCEPT ![p] = records]
  /\ UNCHANGED <<revision, records, acknowledged, outcome>>
Commit(p, answer) ==
  /\ phase[p] = "read" /\ readRevision[p] = revision
  /\ answer \in {"committed", "unknown"}
  /\ phase' = [phase EXCEPT ![p] = "done"]
  /\ revision' = revision + 1
  /\ records' = snapshot[p] \cup {p}
  /\ acknowledged' = IF answer = "committed" THEN acknowledged \cup {p} ELSE acknowledged
  /\ outcome' = [outcome EXCEPT ![p] = answer]
  /\ UNCHANGED <<readRevision, snapshot>>
Conflict(p) ==
  /\ phase[p] = "read" /\ readRevision[p] # revision
  /\ phase' = [phase EXCEPT ![p] = "done"]
  /\ outcome' = [outcome EXCEPT ![p] = "unknown"]
  /\ UNCHANGED <<revision, readRevision, snapshot, records, acknowledged>>
Next == \E p \in Writers: Read(p) \/ Conflict(p) \/ (\E answer \in {"committed", "unknown"}: Commit(p, answer))
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in [Writers -> {"waiting", "read", "done"}]
          /\ revision \in 0..Cardinality(Writers)
          /\ readRevision \in [Writers -> 0..Cardinality(Writers)]
          /\ snapshot \in [Writers -> SUBSET Writers]
          /\ records \subseteq Writers /\ acknowledged \subseteq Writers
          /\ outcome \in [Writers -> {"none", "committed", "unknown"}]
AcknowledgedRetained == acknowledged \subseteq records
ReceiptAtomic == revision = Cardinality(records)
NoUnknownCommitted == ~\E p \in Writers: outcome[p] = "unknown" /\ p \in records
NoUnknownUncommitted == ~\E p \in Writers: outcome[p] = "unknown" /\ p \notin records
NoConcurrentRead == ~(\A p \in Writers: phase[p] = "read")
=============================================================================
