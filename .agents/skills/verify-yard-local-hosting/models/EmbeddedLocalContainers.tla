---------------------- MODULE EmbeddedLocalContainers -------------------
EXTENDS Naturals
CONSTANTS CheckScope, CheckOwner, CheckFee, CheckPolicy, CheckHandoff
VARIABLES embeddedOnly, containerOnly, sourceBound, ownerApproved,
          freeLocal, planAtPolicy, planAtHandoff, phase
facts == <<embeddedOnly, containerOnly, sourceBound, ownerApproved,
           freeLocal, planAtPolicy, planAtHandoff>>
vars == <<facts, phase>>
Eligible == embeddedOnly /\ containerOnly /\ sourceBound
Init == /\ embeddedOnly \in BOOLEAN /\ containerOnly \in BOOLEAN
        /\ sourceBound \in BOOLEAN /\ ownerApproved \in BOOLEAN
        /\ freeLocal \in BOOLEAN /\ planAtPolicy \in BOOLEAN
        /\ planAtHandoff \in BOOLEAN /\ phase = "entry"
Enter == /\ phase = "entry"
         /\ phase' = IF (Eligible \/ ~CheckScope) /\ (ownerApproved \/ ~CheckOwner)
                     THEN "policy" ELSE "rejected"
         /\ UNCHANGED facts
Authorize == /\ phase = "policy"
             /\ phase' = IF (freeLocal \/ ~CheckFee) /\ (planAtPolicy \/ ~CheckPolicy)
                         THEN "approved" ELSE "rejected"
             /\ UNCHANGED facts
Handoff == /\ phase = "approved"
           /\ phase' = IF planAtHandoff \/ ~CheckHandoff THEN "resolved" ELSE "rejected"
           /\ UNCHANGED facts
Done == /\ phase \in {"rejected", "resolved"} /\ UNCHANGED vars
Next == Enter \/ Authorize \/ Handoff \/ Done
Spec == Init /\ [][Next]_vars
Scoped == phase = "resolved" => Eligible
OwnerApproved == phase = "resolved" => ownerApproved
LocalFee == phase = "resolved" => freeLocal
PolicyCurrent == phase = "resolved" => planAtPolicy
HandoffCurrent == phase = "resolved" => planAtHandoff
=========================================================================
