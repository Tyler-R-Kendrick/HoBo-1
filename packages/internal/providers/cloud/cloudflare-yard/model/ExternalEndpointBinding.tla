-------------------- MODULE ExternalEndpointBinding --------------------
EXTENDS Naturals
VARIABLES pricing, unpricedAllowed, decision, admitted, available,
          identityCurrent, checked, checkedIdentity, bound
vars == <<pricing, unpricedAllowed, decision, admitted, available,
          identityCurrent, checked, checkedIdentity, bound>>
Init == /\ pricing \in {"complete", "partial", "unknown"}
        /\ unpricedAllowed \in BOOLEAN /\ available \in BOOLEAN
        /\ identityCurrent \in BOOLEAN /\ decision = "pending"
        /\ admitted = FALSE /\ checked = FALSE /\ checkedIdentity = FALSE
        /\ bound = FALSE
Decide == /\ decision = "pending"
          /\ decision' = IF pricing = "complete" THEN "priced"
                         ELSE IF pricing = "unknown" /\ unpricedAllowed
                              THEN "unpriced" ELSE "deny"
          /\ UNCHANGED <<pricing, unpricedAllowed, admitted, available,
                         identityCurrent, checked, checkedIdentity, bound>>
Admit == /\ decision \in {"priced", "unpriced"} /\ ~admitted
         /\ admitted' = TRUE
         /\ UNCHANGED <<pricing, unpricedAllowed, decision, available,
                        identityCurrent, checked, checkedIdentity, bound>>
Check == /\ admitted /\ available /\ identityCurrent /\ ~checked
         /\ checked' = TRUE /\ checkedIdentity' = identityCurrent
         /\ UNCHANGED <<pricing, unpricedAllowed, decision, admitted,
                        available, identityCurrent, bound>>
Bind == /\ admitted /\ checked /\ checkedIdentity /\ ~bound
        /\ bound' = TRUE
        /\ UNCHANGED <<pricing, unpricedAllowed, decision, admitted,
                       available, identityCurrent, checked, checkedIdentity>>
Revoke == /\ identityCurrent /\ identityCurrent' = FALSE
          /\ UNCHANGED <<pricing, unpricedAllowed, decision, admitted,
                         available, checked, checkedIdentity, bound>>
Next == Decide \/ Admit \/ Check \/ Bind \/ Revoke
Spec == Init /\ [][Next]_vars
AdmissionSound == admitted => (decision = "priced" /\ pricing = "complete") \/
                              (decision = "unpriced" /\ pricing = "unknown" /\ unpricedAllowed)
BoundRequiresAdmission == bound => admitted /\ checked /\ checkedIdentity
CheckWasAuthorized == checked => admitted /\ available /\ checkedIdentity
DeniedWitness == decision # "deny"
SuccessWitness == ~bound
UnpricedWitness == ~(bound /\ decision = "unpriced")
PartialDeniedWitness == ~(pricing = "partial" /\ decision = "deny")
UnavailableWitness == ~(admitted /\ ~available /\ ~checked)
RevokedAfterCheckWitness == ~(bound /\ ~identityCurrent)
=============================================================================
