------------------------ MODULE AwsDocumentRetry ------------------------
EXTENDS Naturals
VARIABLES value, tokenSeen, attempts, state, reapplied
vars == <<value, tokenSeen, attempts, state, reapplied>>
Init == /\ value = 0 /\ tokenSeen = FALSE /\ attempts = 0
        /\ state = "pending" /\ reapplied = FALSE
Attempt == /\ state = "pending" /\ attempts < 2
           /\ IF tokenSeen
                 THEN /\ value' = value /\ tokenSeen' = TRUE
                      /\ state' \in {"pending", "committed"}
                 ELSE IF value = 0
                         THEN /\ value' = 1 /\ tokenSeen' = TRUE
                              /\ state' \in {"pending", "committed"}
                         ELSE /\ value' = value /\ tokenSeen' = FALSE
                              /\ state' = "exists"
           /\ reapplied' = (reapplied \/ (tokenSeen /\ value' # value))
           /\ attempts' = attempts + 1
OtherWrite == /\ tokenSeen /\ value = 1 /\ value' = 2
              /\ UNCHANGED <<tokenSeen, attempts, state, reapplied>>
OtherInsert == /\ ~tokenSeen /\ value = 0 /\ value' = 2
               /\ UNCHANGED <<tokenSeen, attempts, state, reapplied>>
Timeout == /\ state = "pending" /\ state' = "unknown"
           /\ UNCHANGED <<value, tokenSeen, attempts, reapplied>>
Next == Attempt \/ OtherWrite \/ OtherInsert \/ Timeout
Spec == Init /\ [][Next]_vars
TypeOK == /\ value \in {0, 1, 2} /\ tokenSeen \in BOOLEAN
          /\ attempts \in 0..2 /\ state \in {"pending", "committed", "unknown", "exists"}
          /\ reapplied \in BOOLEAN
NoReapply == ~reapplied
SuccessWasApplied == state = "committed" => tokenSeen
ExistsWasNotApplied == state = "exists" => attempts = 1
WitnessUnknownApplied == ~(state = "unknown" /\ tokenSeen)
WitnessConcurrentRetry == ~(attempts = 2 /\ value = 2 /\ tokenSeen)
WitnessExists == state # "exists"
=============================================================================
