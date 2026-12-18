--------------------------- MODULE ExternalAdmission -------------------------
EXTENDS Naturals
Pricing == {"priced", "unpriced", "unavailable"}
VARIABLES pricing, budgetAllowed, authorized, phase, admitted, checks
vars == <<pricing, budgetAllowed, authorized, phase, admitted, checks>>
Init == /\ pricing \in Pricing /\ budgetAllowed \in BOOLEAN /\ authorized \in BOOLEAN
        /\ phase = "initial" /\ admitted = FALSE /\ checks = 0
Preview == /\ phase = "initial" /\ phase' = "previewed"
           /\ UNCHANGED <<pricing, budgetAllowed, authorized, admitted, checks>>
Decision == /\ phase = "previewed"
            /\ IF (pricing = "priced" /\ budgetAllowed) \/ (pricing = "unpriced" /\ authorized)
               THEN /\ admitted' = TRUE /\ phase' = "admitted"
               ELSE /\ admitted' = FALSE /\ phase' = "denied"
            /\ UNCHANGED <<pricing, budgetAllowed, authorized, checks>>
Check == /\ phase = "admitted" /\ phase' = "applied" /\ checks' = checks + 1
         /\ UNCHANGED <<pricing, budgetAllowed, authorized, admitted>>
Terminal == /\ phase \in {"applied", "denied"} /\ UNCHANGED vars
Next == Preview \/ Decision \/ Check \/ Terminal
Spec == Init /\ [][Next]_vars
AdmittedBeforeCheck == checks > 0 => admitted
AuthorizedAdmission == admitted => (pricing = "priced" /\ budgetAllowed) \/ (pricing = "unpriced" /\ authorized)
CheckWitness == checks = 0
=============================================================================
