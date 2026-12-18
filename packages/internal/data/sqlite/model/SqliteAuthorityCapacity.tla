----------------------- MODULE SqliteAuthorityCapacity -----------------------
EXTENDS Naturals
CONSTANT Limit
VARIABLES occupied, callbacks, providers, pending
vars == <<occupied, callbacks, providers, pending>>
Init == /\ occupied = 0 /\ callbacks = 0 /\ providers = 0 /\ pending = 0
Start == /\ occupied < Limit /\ occupied' = occupied + 1 /\ callbacks' = callbacks + 1
         /\ UNCHANGED <<providers, pending>>
Accept == /\ callbacks > 0 /\ callbacks' = callbacks - 1 /\ providers' = providers + 1
          /\ UNCHANGED <<occupied, pending>>
Deny == /\ callbacks > 0 /\ callbacks' = callbacks - 1 /\ occupied' = occupied - 1
        /\ UNCHANGED <<providers, pending>>
AsyncDecision == /\ callbacks > 0 /\ callbacks' = callbacks - 1 /\ pending' = pending + 1
                 /\ UNCHANGED <<occupied, providers>>
ProviderSettles == /\ providers > 0 /\ providers' = providers - 1 /\ occupied' = occupied - 1
                   /\ UNCHANGED <<callbacks, pending>>
AuthoritySettles == /\ pending > 0 /\ pending' = pending - 1 /\ occupied' = occupied - 1
                    /\ UNCHANGED <<callbacks, providers>>
Next == Start \/ Accept \/ Deny \/ AsyncDecision \/ ProviderSettles \/ AuthoritySettles
Spec == Init /\ [][Next]_vars
TypeOK == /\ occupied \in 0..Limit /\ callbacks \in 0..Limit
          /\ providers \in 0..Limit /\ pending \in 0..Limit
Accounting == occupied = callbacks + providers + pending
WitnessPending == pending = 0
WitnessSaturation == occupied # Limit
WitnessPendingSaturation == ~(pending > 0 /\ occupied = Limit)
=============================================================================
