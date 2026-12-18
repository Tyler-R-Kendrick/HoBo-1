----------------------- MODULE SqliteDocumentExecutor -----------------------
EXTENDS Naturals, FiniteSets
CONSTANT Calls, Limit
VARIABLES active, slot, committed, outcome, authorized, startedAuthorized, disclosedAuthorized,
          expired, startedInTime, disclosedInTime
vars == <<active, slot, committed, outcome, authorized, startedAuthorized, disclosedAuthorized,
          expired, startedInTime, disclosedInTime>>
Init == /\ active = [c \in Calls |-> FALSE]
        /\ slot = [c \in Calls |-> FALSE]
        /\ committed = [c \in Calls |-> FALSE]
        /\ outcome = [c \in Calls |-> "none"]
        /\ authorized \in BOOLEAN
        /\ startedAuthorized = [c \in Calls |-> FALSE]
        /\ disclosedAuthorized = [c \in Calls |-> FALSE]
        /\ expired = [c \in Calls |-> FALSE]
        /\ startedInTime = [c \in Calls |-> FALSE]
        /\ disclosedInTime = [c \in Calls |-> FALSE]
Start(c) == /\ outcome[c] = "none" /\ ~active[c] /\ authorized /\ ~expired[c]
            /\ Cardinality({x \in Calls : slot[x]}) < Limit
            /\ active' = [active EXCEPT ![c] = TRUE]
            /\ slot' = [slot EXCEPT ![c] = TRUE]
            /\ startedAuthorized' = [startedAuthorized EXCEPT ![c] = authorized]
            /\ startedInTime' = [startedInTime EXCEPT ![c] = ~expired[c]]
            /\ UNCHANGED <<committed, outcome, authorized, disclosedAuthorized, expired, disclosedInTime>>
Commit(c) == /\ active[c] /\ ~committed[c]
             /\ committed' = [committed EXCEPT ![c] = TRUE]
             /\ UNCHANGED <<active, slot, outcome, authorized, startedAuthorized, disclosedAuthorized,
                            expired, startedInTime, disclosedInTime>>
Timeout(c) == /\ active[c] /\ outcome[c] = "none"
              /\ outcome' = [outcome EXCEPT ![c] = "unknown"]
              /\ UNCHANGED <<active, slot, committed, authorized, startedAuthorized, disclosedAuthorized,
                             expired, startedInTime, disclosedInTime>>
Settle(c) == /\ active[c]
             /\ active' = [active EXCEPT ![c] = FALSE]
             /\ slot' = [slot EXCEPT ![c] = FALSE]
             /\ outcome' = [outcome EXCEPT ![c] = IF @ = "unknown" THEN @
                              ELSE IF committed[c] /\ authorized /\ ~expired[c] THEN "ok" ELSE "unknown"]
             /\ disclosedAuthorized' = [disclosedAuthorized EXCEPT ![c] = authorized]
             /\ disclosedInTime' = [disclosedInTime EXCEPT ![c] = ~expired[c]]
             /\ UNCHANGED <<committed, authorized, startedAuthorized, expired, startedInTime>>
Revoke == /\ authorized /\ authorized' = FALSE
          /\ UNCHANGED <<active, slot, committed, outcome, startedAuthorized, disclosedAuthorized,
                         expired, startedInTime, disclosedInTime>>
Expire(c) == /\ ~expired[c] /\ expired' = [expired EXCEPT ![c] = TRUE]
             /\ UNCHANGED <<active, slot, committed, outcome, authorized, startedAuthorized,
                            disclosedAuthorized, startedInTime, disclosedInTime>>
Next == (\E c \in Calls: Start(c) \/ Commit(c) \/ Timeout(c) \/ Settle(c) \/ Expire(c)) \/ Revoke
Spec == Init /\ [][Next]_vars
TypeOK == /\ slot \in [Calls -> BOOLEAN] /\ active \in [Calls -> BOOLEAN] /\ committed \in [Calls -> BOOLEAN]
          /\ outcome \in [Calls -> {"none", "unknown", "ok"}]
          /\ authorized \in BOOLEAN /\ startedAuthorized \in [Calls -> BOOLEAN]
          /\ disclosedAuthorized \in [Calls -> BOOLEAN]
          /\ expired \in [Calls -> BOOLEAN] /\ startedInTime \in [Calls -> BOOLEAN]
          /\ disclosedInTime \in [Calls -> BOOLEAN]
Bounded == Cardinality({c \in Calls: slot[c]}) <= Limit
EffectRequiresAuthorization == \A c \in Calls: committed[c] => startedAuthorized[c]
DisclosureRequiresCommitAndAuthorization == \A c \in Calls: outcome[c] = "ok" => committed[c] /\ disclosedAuthorized[c]
TimeoutKeepsSlot == \A c \in Calls: active[c] => slot[c]
DispatchBeforeDeadline == \A c \in Calls: active[c] => startedInTime[c]
DisclosureBeforeDeadline == \A c \in Calls: outcome[c] = "ok" => disclosedInTime[c]
WitnessLateCommit == \A c \in Calls: ~(outcome[c] = "unknown" /\ committed[c])
WitnessSuccess == \A c \in Calls: outcome[c] # "ok"
WitnessRevoked == \A c \in Calls: ~(committed[c] /\ ~authorized /\ outcome[c] = "unknown")
WitnessExpiredBeforeDispatch == \A c \in Calls: ~(expired[c] /\ ~active[c] /\ outcome[c] = "none")
WitnessExpiredWrite == \A c \in Calls: ~(expired[c] /\ committed[c] /\ outcome[c] = "unknown")
=============================================================================
