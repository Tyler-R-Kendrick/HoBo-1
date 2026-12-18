---------------------------- MODULE BindleFlagScope ----------------------------
EXTENDS FiniteSets
VARIABLES granted, active, dispatched, occupied, timedOut, settled, disclosed,
          disclosureActive, quarantined, outcome, fallback, value, source
vars == <<granted, active, dispatched, occupied, timedOut, settled, disclosed,
          disclosureActive, quarantined, outcome, fallback, value, source>>
Init == /\ granted \in BOOLEAN /\ active = TRUE /\ dispatched = FALSE
        /\ occupied = FALSE /\ timedOut = FALSE /\ settled = FALSE
        /\ disclosed = FALSE /\ disclosureActive = FALSE /\ quarantined = FALSE
        /\ outcome = "pending" /\ fallback \in BOOLEAN /\ value = FALSE
        /\ source = "none"
Dispatch == /\ ~dispatched /\ ~occupied /\ active /\ granted
            /\ dispatched' = TRUE /\ occupied' = TRUE
            /\ UNCHANGED <<granted, active, timedOut, settled, disclosed,
                           disclosureActive, quarantined, outcome, fallback, value, source>>
Revoke == /\ active /\ active' = FALSE
          /\ UNCHANGED <<granted, dispatched, occupied, timedOut, settled, disclosed,
                         disclosureActive, quarantined, outcome, fallback, value, source>>
Timeout == /\ occupied /\ ~timedOut /\ ~settled /\ ~quarantined
           /\ timedOut' = TRUE /\ outcome' = "unavailable"
           /\ UNCHANGED <<granted, active, dispatched, occupied, settled, disclosed,
                          disclosureActive, quarantined, fallback, value, source>>
Fault == /\ occupied /\ ~settled /\ ~quarantined
         /\ quarantined' = TRUE
         /\ outcome' = IF outcome = "pending" THEN "unavailable" ELSE outcome
         /\ UNCHANGED <<granted, active, dispatched, occupied, timedOut, settled, disclosed,
                        disclosureActive, fallback, value, source>>
Settle(kind, returned) ==
  /\ occupied /\ ~settled /\ ~quarantined
  /\ kind \in {"evaluated", "fallback"} /\ returned \in BOOLEAN
  /\ settled' = TRUE /\ occupied' = FALSE /\ source' = kind
  /\ disclosed' = active /\ ~timedOut /\ (kind # "fallback" \/ returned = fallback)
  /\ disclosureActive' = active /\ disclosed'
  /\ value' = returned
  /\ outcome' = IF timedOut THEN outcome
                 ELSE IF disclosed' THEN kind ELSE "unavailable"
  /\ UNCHANGED <<granted, active, dispatched, timedOut, quarantined, fallback>>
Next == Dispatch \/ Revoke \/ Timeout \/ Fault \/
        (\E kind \in {"evaluated", "fallback"}, returned \in BOOLEAN: Settle(kind, returned))
Spec == Init /\ [][Next]_vars
TypeOK == /\ granted \in BOOLEAN /\ active \in BOOLEAN /\ dispatched \in BOOLEAN
          /\ occupied \in BOOLEAN /\ timedOut \in BOOLEAN /\ settled \in BOOLEAN
          /\ disclosed \in BOOLEAN /\ disclosureActive \in BOOLEAN /\ quarantined \in BOOLEAN
          /\ outcome \in {"pending", "evaluated", "fallback", "unavailable"}
          /\ fallback \in BOOLEAN /\ value \in BOOLEAN
          /\ source \in {"none", "evaluated", "fallback"}
OnlyGranted == dispatched => granted
RetainsCapacity == timedOut /\ ~settled => occupied
QuarantineRetainsCapacity == quarantined => occupied
DisclosureIsCurrent == disclosed => dispatched /\ settled /\ ~timedOut /\ disclosureActive
FallbackMatchesRequest == outcome = "fallback" => value = fallback
WitnessEvaluated == outcome # "evaluated"
WitnessFallback == outcome # "fallback"
WitnessTimeout == ~timedOut
WitnessQuarantine == ~quarantined
=============================================================================
