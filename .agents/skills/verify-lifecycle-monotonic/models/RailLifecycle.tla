---------------------------- MODULE RailLifecycle ----------------------------
EXTENDS Naturals
CONSTANTS KeepOnRepublish, ApproveOnlyDraft, RetiredBlocksActivation,
          RetiredBlocksDeactivation, CreateOnce
Hashes == {"h1", "h2"}
Statuses == {"absent", "draft", "approved", "active", "retired"}
Rank(s) == CASE s = "absent" -> 0 [] s = "draft" -> 1 [] s = "approved" -> 2
           [] s = "active" -> 3 [] OTHER -> 4
Kinds == {"Published", "Approved", "Activated", "Deactivated", "Retired"}
Events == {[kind |-> k, hash |-> h] : k \in Kinds, h \in Hashes}
          \cup {[kind |-> "Created", hash |-> "none"], [kind |-> "Closed", hash |-> "none"]}
VARIABLES status, retiredHashes, active, closed, sent, everRetired, everClosed, lowered
vars == <<status, retiredHashes, active, closed, sent, everRetired, everClosed, lowered>>

Init == /\ status = [h \in Hashes |-> "absent"]
        /\ retiredHashes = {} /\ active = "boot" /\ closed = FALSE
        /\ sent = {[kind |-> "Created", hash |-> "none"]}
        /\ everRetired = {} /\ everClosed = FALSE /\ lowered = FALSE

Republish(e) == e.kind \in {"Published", "Approved"}

FoldStatus(e) ==
  LET h == e.hash IN
  CASE e.kind = "Published" ->
         IF status[h] = "absent" \/ ~KeepOnRepublish
           THEN [status EXCEPT ![h] = IF h \in retiredHashes THEN "retired" ELSE "draft"]
           ELSE status
    [] e.kind = "Approved" ->
         IF status[h] = "absent"
           THEN [status EXCEPT ![h] = IF h \in retiredHashes THEN "retired" ELSE "approved"]
         ELSE IF status[h] = "draft" \/ ~ApproveOnlyDraft
           THEN [status EXCEPT ![h] = "approved"]
           ELSE status
    [] e.kind = "Activated" ->
         IF (h \in retiredHashes /\ RetiredBlocksActivation) \/ status[h] = "absent"
           THEN status
           ELSE [g \in Hashes |-> IF g = h THEN "active"
                                 ELSE IF status[g] = "active" THEN "approved" ELSE status[g]]
    [] e.kind = "Deactivated" ->
         IF status[h] = "absent" THEN status
         ELSE [status EXCEPT ![h] =
                 IF status[h] = "retired" /\ RetiredBlocksDeactivation THEN "retired" ELSE "approved"]
    [] e.kind = "Retired" ->
         IF status[h] = "absent" THEN status ELSE [status EXCEPT ![h] = "retired"]
    [] OTHER -> status

Apply(e) ==
  LET h == e.hash
      nextStatus == FoldStatus(e)
  IN /\ status' = nextStatus
     /\ retiredHashes' = IF e.kind = "Retired" THEN retiredHashes \cup {h} ELSE retiredHashes
     /\ active' = CASE e.kind = "Activated" ->
                         IF h \in retiredHashes /\ RetiredBlocksActivation THEN active ELSE h
                    [] e.kind \in {"Deactivated", "Retired"} -> IF active = h THEN "none" ELSE active
                    [] e.kind = "Created" -> IF CreateOnce THEN active ELSE "boot"
                    [] OTHER -> active
     /\ closed' = CASE e.kind = "Closed" -> TRUE
                    [] e.kind = "Created" -> IF CreateOnce THEN closed ELSE FALSE
                    [] OTHER -> closed
     /\ sent' = sent \cup {e}
     /\ everRetired' = IF e.kind = "Retired" THEN everRetired \cup {h} ELSE everRetired
     /\ everClosed' = (everClosed \/ e.kind = "Closed")
     /\ lowered' = (lowered \/ (Republish(e) /\ \E g \in Hashes : Rank(nextStatus[g]) < Rank(status[g])))

Usable(h) == status[h] \notin {"absent", "retired"}

Publish(h) == IF status[h] = "absent" THEN Apply([kind |-> "Published", hash |-> h]) ELSE UNCHANGED vars
Approve(h) == Usable(h) /\ Apply([kind |-> "Approved", hash |-> h])
Activate(h) == Usable(h) /\ Apply([kind |-> "Activated", hash |-> h])
Retire(h) == Apply([kind |-> "Retired", hash |-> h])
Close == Apply([kind |-> "Closed", hash |-> "none"])
StaleActivate(h) == status[h] # "absent" /\ Apply([kind |-> "Activated", hash |-> h])
StaleDeactivate(h) == status[h] # "absent" /\ Apply([kind |-> "Deactivated", hash |-> h])
Redeliver(e) == e \in sent /\ Apply(e)

Next == \/ \E h \in Hashes : Publish(h) \/ Approve(h) \/ Activate(h) \/ Retire(h)
                             \/ StaleActivate(h) \/ StaleDeactivate(h)
        \/ Close
        \/ \E e \in Events : Redeliver(e)
Spec == Init /\ [][Next]_vars

TypeOK == /\ status \in [Hashes -> Statuses]
          /\ retiredHashes \subseteq Hashes /\ everRetired \subseteq Hashes
          /\ active \in Hashes \cup {"boot", "none"}
          /\ closed \in BOOLEAN /\ everClosed \in BOOLEAN /\ lowered \in BOOLEAN
          /\ sent \subseteq Events
TerminalAbsorbing == /\ \A h \in everRetired : status[h] \in {"absent", "retired"} /\ active # h
                     /\ everClosed => closed
VersionMonotonic == ~lowered
=============================================================================
