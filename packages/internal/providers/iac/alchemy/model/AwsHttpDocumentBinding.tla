-------------------- MODULE AwsHttpDocumentBinding --------------------
EXTENDS Naturals
VARIABLES table, granted, authorized, active, operation, state, wrongDispatch, wrongDisclosure, outcome
vars == <<table, granted, authorized, active, operation, state, wrongDispatch, wrongDisclosure, outcome>>
Init == /\ table \in {"mapped", "other"} /\ granted \in BOOLEAN
        /\ authorized \in BOOLEAN /\ active = TRUE
        /\ operation \in {"read", "write"} /\ state = "idle"
        /\ wrongDispatch = FALSE /\ wrongDisclosure = FALSE /\ outcome = "none"
Dispatch == /\ state = "idle" /\ table = "mapped" /\ granted /\ authorized /\ active
            /\ state' = "pending" /\ wrongDispatch' = (table # "mapped" \/ ~granted \/ ~authorized \/ ~active)
            /\ UNCHANGED <<table, granted, authorized, active, operation, wrongDisclosure, outcome>>
Withdraw == /\ authorized /\ authorized' = FALSE
            /\ UNCHANGED <<table, granted, active, operation, state, wrongDispatch, wrongDisclosure, outcome>>
FinishRequest == /\ active /\ active' = FALSE
                 /\ UNCHANGED <<table, granted, authorized, operation, state, wrongDispatch, wrongDisclosure, outcome>>
Complete == /\ state = "pending" /\ authorized /\ active
            /\ state' = "done" /\ outcome' = "known" /\ wrongDisclosure' = (~authorized \/ ~active)
            /\ UNCHANGED <<table, granted, authorized, active, operation, wrongDispatch>>
LoseAuthority == /\ state = "pending" /\ (~authorized \/ ~active)
                 /\ state' = "done" /\ outcome' = IF operation = "write" THEN "unknown" ELSE "unavailable"
                 /\ UNCHANGED <<table, granted, authorized, active, operation, wrongDispatch, wrongDisclosure>>
Next == Dispatch \/ Withdraw \/ FinishRequest \/ Complete \/ LoseAuthority
Spec == Init /\ [][Next]_vars
TypeOK == /\ table \in {"mapped", "other"} /\ granted \in BOOLEAN /\ authorized \in BOOLEAN /\ active \in BOOLEAN
          /\ operation \in {"read", "write"} /\ state \in {"idle", "pending", "done"}
          /\ wrongDispatch \in BOOLEAN /\ wrongDisclosure \in BOOLEAN
          /\ outcome \in {"none", "known", "unknown", "unavailable"}
BoundAndGranted == ~wrongDispatch
NoDisclosureAfterRevocation == ~wrongDisclosure
ReadIsNotUnknown == operation = "read" => outcome # "unknown"
WriteIsNotUnavailable == operation = "write" => outcome # "unavailable"
WitnessSuccess == outcome # "known"
WitnessUnknownWrite == outcome # "unknown"
WitnessUnavailableRead == outcome # "unavailable"
=============================================================================
