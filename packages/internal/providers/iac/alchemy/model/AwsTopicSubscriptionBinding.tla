------------------ MODULE AwsTopicSubscriptionBinding ------------------
VARIABLES allowed, authorized, active, method, inputGroup, capturedGroup,
          inputDestination, capturedDestination, state, invalidDispatch,
          invalidDisclosure, outcome
vars == <<allowed, authorized, active, method, inputGroup, capturedGroup,
          inputDestination, capturedDestination, state, invalidDispatch,
          invalidDisclosure, outcome>>
Init == /\ allowed \in BOOLEAN /\ authorized \in BOOLEAN /\ active = TRUE
        /\ method \in {"ensure", "consume", "ack", "nack"}
        /\ inputGroup \in {"granted", "other"} /\ capturedGroup = "none"
        /\ inputDestination \in {"granted", "other"} /\ capturedDestination = "none"
        /\ state = "idle" /\ invalidDispatch = FALSE
        /\ invalidDisclosure = FALSE /\ outcome = "none"
Capture == /\ state = "idle" /\ state' = "captured"
           /\ capturedGroup' = inputGroup /\ capturedDestination' = inputDestination
           /\ UNCHANGED <<allowed, authorized, active, method, inputGroup, inputDestination, invalidDispatch, invalidDisclosure, outcome>>
Edit == /\ inputGroup' = IF inputGroup = "granted" THEN "other" ELSE "granted"
        /\ UNCHANGED <<allowed, authorized, active, method, capturedGroup, inputDestination, capturedDestination, state, invalidDispatch, invalidDisclosure, outcome>>
EditDestination == /\ inputDestination' = IF inputDestination = "granted" THEN "other" ELSE "granted"
                   /\ UNCHANGED <<allowed, authorized, active, method, inputGroup, capturedGroup, capturedDestination, state, invalidDispatch, invalidDisclosure, outcome>>
Withdraw == /\ authorized /\ authorized' = FALSE
            /\ UNCHANGED <<allowed, active, method, inputGroup, capturedGroup, inputDestination, capturedDestination, state, invalidDispatch, invalidDisclosure, outcome>>
Close == /\ active /\ active' = FALSE
         /\ UNCHANGED <<allowed, authorized, method, inputGroup, capturedGroup, inputDestination, capturedDestination, state, invalidDispatch, invalidDisclosure, outcome>>
DestinationGrant == method # "ensure" \/ capturedDestination = "granted"
Dispatch == /\ state = "captured" /\ allowed /\ authorized /\ active /\ capturedGroup = "granted" /\ DestinationGrant
            /\ state' = "pending" /\ invalidDispatch' = (~allowed \/ ~authorized \/ ~active \/ capturedGroup # "granted" \/ (method = "ensure" /\ capturedDestination # "granted"))
            /\ UNCHANGED <<allowed, authorized, active, method, inputGroup, capturedGroup, inputDestination, capturedDestination, invalidDisclosure, outcome>>
Accept == /\ state = "pending" /\ allowed /\ authorized /\ active /\ capturedGroup = "granted" /\ DestinationGrant
          /\ state' = "done" /\ outcome' = "committed"
          /\ invalidDisclosure' = (~allowed \/ ~authorized \/ ~active \/ capturedGroup # "granted" \/ (method = "ensure" /\ capturedDestination # "granted"))
          /\ UNCHANGED <<allowed, authorized, active, method, inputGroup, capturedGroup, inputDestination, capturedDestination, invalidDispatch>>
Unknown == /\ state = "pending" /\ state' = "done" /\ outcome' = "unknown"
           /\ UNCHANGED <<allowed, authorized, active, method, inputGroup, capturedGroup, inputDestination, capturedDestination, invalidDispatch, invalidDisclosure>>
Next == Capture \/ Edit \/ EditDestination \/ Withdraw \/ Close \/ Dispatch \/ Accept \/ Unknown
Spec == Init /\ [][Next]_vars
TypeOK == /\ allowed \in BOOLEAN /\ authorized \in BOOLEAN /\ active \in BOOLEAN
          /\ method \in {"ensure", "consume", "ack", "nack"}
          /\ inputGroup \in {"granted", "other"} /\ capturedGroup \in {"none", "granted", "other"}
          /\ inputDestination \in {"granted", "other"} /\ capturedDestination \in {"none", "granted", "other"}
          /\ state \in {"idle", "captured", "pending", "done"}
          /\ invalidDispatch \in BOOLEAN /\ invalidDisclosure \in BOOLEAN
          /\ outcome \in {"none", "committed", "unknown"}
AuthorizedDispatch == ~invalidDispatch
NoDisclosureAfterRevocation == ~invalidDisclosure
WitnessCommitted == outcome # "committed"
WitnessUnknown == outcome # "unknown"
WitnessCapturedEdit == ~(state = "pending" /\ inputGroup # capturedGroup)
WitnessCapturedDestinationEdit == ~(state = "pending" /\ method = "ensure" /\ inputDestination # capturedDestination)
WitnessEnsure == ~(state = "pending" /\ method = "ensure")
WitnessConsume == ~(state = "pending" /\ method = "consume")
WitnessAck == ~(state = "pending" /\ method = "ack")
WitnessNack == ~(state = "pending" /\ method = "nack")
=============================================================================
