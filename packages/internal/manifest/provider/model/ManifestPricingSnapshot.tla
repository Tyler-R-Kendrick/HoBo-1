----------------------- MODULE ManifestPricingSnapshot -----------------------
EXTENDS Naturals
Inputs == {"invalid", "unavailable", "zero", "priced"}
VARIABLES source, snapshot, phase, result
vars == <<source, snapshot, phase, result>>
Init == /\ source \in Inputs /\ snapshot = "none"
        /\ phase = "initial" /\ result = "pending"
Validate == /\ phase = "initial"
            /\ IF source = "invalid"
               THEN /\ phase' = "rejected" /\ snapshot' = "none"
               ELSE /\ phase' = "validated" /\ snapshot' = source
            /\ UNCHANGED <<source, result>>
Mutate == /\ source' \in Inputs /\ UNCHANGED <<snapshot, phase, result>>
Lower == /\ phase = "validated" /\ phase' = "complete"
         /\ result' = snapshot
         /\ UNCHANGED <<source, snapshot>>
Next == Validate \/ Mutate \/ Lower
Spec == Init /\ [][Next]_vars
TypeOK == /\ source \in Inputs /\ snapshot \in Inputs \cup {"none"}
          /\ phase \in {"initial", "validated", "rejected", "complete"}
          /\ result \in Inputs \cup {"pending"}
ValidCatalog == phase = "complete" => /\ snapshot # "invalid"
                                            /\ result = snapshot
ZeroRequiresDeclaredZero == result = "zero" => snapshot = "zero"
UnavailableWitness == result # "unavailable"
ZeroWitness == result # "zero"
PricedWitness == result # "priced"
RejectedWitness == phase # "rejected"
MutationWitness == ~(phase = "complete" /\ source # snapshot)
=============================================================================
