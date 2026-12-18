------------------------- MODULE YardUnpricedQuote -------------------------
EXTENDS Naturals
VARIABLES phase, unknown, candidates, durable, quote, workBound, policy
vars == <<phase, unknown, candidates, durable, quote, workBound, policy>>
Init == /\ phase = "ready" /\ unknown \in BOOLEAN /\ candidates \in {1, 2}
        /\ durable \in BOOLEAN /\ quote \in BOOLEAN /\ workBound \in BOOLEAN /\ policy \in BOOLEAN
Prepare == /\ phase = "ready" /\ (~unknown \/ candidates = 1) /\ phase' = "prepared"
           /\ UNCHANGED <<unknown, candidates, durable, quote, workBound, policy>>
Reserve == /\ phase = "prepared" /\ durable /\ quote /\ workBound /\ policy
           /\ phase' = "reserved"
           /\ UNCHANGED <<unknown, candidates, durable, quote, workBound, policy>>
Issue == /\ phase = "reserved" /\ phase' = "issued"
         /\ UNCHANGED <<unknown, candidates, durable, quote, workBound, policy>>
Reject == /\ phase \in {"ready", "prepared"} /\ phase' = "rejected"
          /\ UNCHANGED <<unknown, candidates, durable, quote, workBound, policy>>
Spec == Init /\ [][Prepare \/ Reserve \/ Issue \/ Reject]_vars
TypeOK == /\ phase \in {"ready", "prepared", "reserved", "issued", "rejected"}
          /\ unknown \in BOOLEAN /\ candidates \in {1, 2}
          /\ durable \in BOOLEAN /\ quote \in BOOLEAN /\ workBound \in BOOLEAN /\ policy \in BOOLEAN
UniqueUnknown == phase \in {"prepared", "reserved", "issued"} /\ unknown => candidates = 1
IssuedAuthorized == phase = "issued" => durable /\ quote /\ workBound /\ policy
WitnessIssuedUnknown == ~(phase = "issued" /\ unknown)
WitnessAmbiguousReject == ~(phase = "rejected" /\ unknown /\ candidates = 2)
WitnessUnboundReject == ~(phase = "rejected" /\ unknown /\ ~workBound)
=============================================================================
