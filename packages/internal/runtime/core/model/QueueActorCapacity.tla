-------------------------- MODULE QueueActorCapacity --------------------------
EXTENDS Naturals, FiniteSets
CONSTANT Calls, Limit
VARIABLES state, pending, returned, slot, lateStart
vars == <<state, pending, returned, slot, lateStart>>
Init == /\ state = [c \in Calls |-> "idle"]
        /\ pending = [c \in Calls |-> FALSE]
        /\ returned = [c \in Calls |-> FALSE]
        /\ slot = [c \in Calls |-> FALSE]
        /\ lateStart = FALSE
Admit(c) ==
  /\ state[c] = "idle" /\ Cardinality({x \in Calls : slot[x]}) < Limit
  /\ state' = [state EXCEPT ![c] = "active"]
  /\ slot' = [slot EXCEPT ![c] = TRUE]
  /\ UNCHANGED <<pending, returned, lateStart>>
StartDb(c) ==
  /\ state[c] = "active" /\ ~returned[c] /\ ~pending[c]
  /\ pending' = [pending EXCEPT ![c] = TRUE]
  /\ lateStart' = (lateStart \/ returned[c])
  /\ UNCHANGED <<state, returned, slot>>
Timeout(c) ==
  /\ state[c] = "active" /\ ~returned[c]
  /\ returned' = [returned EXCEPT ![c] = TRUE]
  /\ slot' = [slot EXCEPT ![c] = pending[c]]
  /\ state' = [state EXCEPT ![c] = IF pending[c] THEN "active" ELSE "done"]
  /\ UNCHANGED <<pending, lateStart>>
SettleDb(c) ==
  /\ state[c] = "active" /\ pending[c]
  /\ pending' = [pending EXCEPT ![c] = FALSE]
  /\ slot' = [slot EXCEPT ![c] = ~returned[c]]
  /\ state' = [state EXCEPT ![c] = IF returned[c] THEN "done" ELSE "active"]
  /\ UNCHANGED <<returned, lateStart>>
Next == \E c \in Calls: Admit(c) \/ StartDb(c) \/ Timeout(c) \/ SettleDb(c)
Spec == Init /\ [][Next]_vars
TypeOK == /\ state \in [Calls -> {"idle", "active", "done"}]
          /\ pending \in [Calls -> BOOLEAN] /\ returned \in [Calls -> BOOLEAN]
          /\ slot \in [Calls -> BOOLEAN] /\ lateStart \in BOOLEAN
Bounded == Cardinality({c \in Calls : slot[c]}) <= Limit
PendingRetainsSlot == \A c \in Calls: pending[c] => slot[c]
NoLateStart == ~lateStart
DoneReleasesSlot == \A c \in Calls: state[c] = "done" => ~slot[c]
WitnessTimeoutPending == \A c \in Calls: ~(returned[c] /\ pending[c])
WitnessCapacityFull == Cardinality({c \in Calls : slot[c]}) < Limit
=============================================================================
