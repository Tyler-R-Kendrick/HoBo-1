------------------------ MODULE AtomicTopicDeadLetter ------------------------
EXTENDS Naturals
VARIABLES phase, authorized, source, dead, receipt, outcome, badDisclosure, recovered
vars == <<phase, authorized, source, dead, receipt, outcome, badDisclosure, recovered>>
Init == /\ phase = "ready" /\ authorized = TRUE /\ source = "leased"
        /\ dead = 0 /\ receipt = FALSE /\ outcome = "none"
        /\ badDisclosure = FALSE /\ recovered = FALSE
Revoke == /\ authorized /\ authorized' = FALSE
          /\ UNCHANGED <<phase, source, dead, receipt, outcome, badDisclosure, recovered>>
Settle == /\ phase = "ready" /\ authorized /\ source = "leased" /\ ~receipt
          /\ source' = "settled" /\ dead' = dead + 1 /\ receipt' = TRUE /\ phase' = "committed"
          /\ UNCHANGED <<authorized, outcome, badDisclosure, recovered>>
Disclose == /\ phase = "committed" /\ authorized
            /\ phase' = "done" /\ outcome' = "committed" /\ badDisclosure' = ~authorized
            /\ UNCHANGED <<authorized, source, dead, receipt, recovered>>
Lost == /\ phase = "committed" /\ phase' = "unknown" /\ outcome' = "unknown"
        /\ UNCHANGED <<authorized, source, dead, receipt, badDisclosure, recovered>>
Retry == /\ phase = "unknown" /\ authorized /\ receipt
         /\ phase' = "done" /\ outcome' = "committed" /\ recovered' = TRUE /\ badDisclosure' = ~authorized
         /\ UNCHANGED <<authorized, source, dead, receipt>>
Next == Revoke \/ Settle \/ Disclose \/ Lost \/ Retry
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in {"ready", "committed", "unknown", "done"}
          /\ authorized \in BOOLEAN /\ source \in {"leased", "settled"}
          /\ dead \in 0..1 /\ receipt \in BOOLEAN
          /\ outcome \in {"none", "committed", "unknown"}
          /\ badDisclosure \in BOOLEAN /\ recovered \in BOOLEAN
AtomicTransfer == (source = "settled") <=> (dead = 1 /\ receipt)
NoDuplicateDeadLetter == dead <= 1
AuthorizedDisclosure == ~badDisclosure
WitnessUnknown == outcome # "unknown"
WitnessRecovered == ~recovered
=============================================================================
