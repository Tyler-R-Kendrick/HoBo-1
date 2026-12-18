------------------------ MODULE WebSocketComponentStartup ------------------------
EXTENDS FiniteSets
VARIABLES state, enabled, session, pending, lateDispatch, lateDisclosure
vars == <<state, enabled, session, pending, lateDispatch, lateDisclosure>>
Init == /\ state = "idle" /\ enabled = TRUE /\ session = FALSE /\ pending = FALSE
        /\ lateDispatch = FALSE /\ lateDisclosure = FALSE
Start == /\ state = "idle" /\ enabled /\ ~session /\ ~pending /\ state' = "starting"
         /\ UNCHANGED <<enabled, session, pending, lateDispatch, lateDisclosure>>
Attach == /\ enabled /\ state # "starting" /\ ~session /\ session' = TRUE
          /\ UNCHANGED <<state, enabled, pending, lateDispatch, lateDisclosure>>
Detach == /\ session /\ session' = FALSE
          /\ UNCHANGED <<state, enabled, pending, lateDispatch, lateDisclosure>>
Dispatch == /\ enabled /\ session /\ ~pending /\ pending' = TRUE
            /\ lateDispatch' = (lateDispatch \/ state = "unknown")
            /\ UNCHANGED <<state, enabled, session, lateDisclosure>>
Settle == /\ pending /\ pending' = FALSE
          /\ lateDisclosure' = (lateDisclosure \/ (enabled /\ state = "unknown"))
          /\ UNCHANGED <<state, enabled, session, lateDispatch>>
Complete == /\ state = "starting" /\ enabled /\ ~session /\ ~pending /\ state' = "started"
            /\ UNCHANGED <<enabled, session, pending, lateDispatch, lateDisclosure>>
Timeout == /\ state = "starting" /\ state' = "unknown" /\ enabled' = FALSE
           /\ UNCHANGED <<session, pending, lateDispatch, lateDisclosure>>
Next == Start \/ Attach \/ Detach \/ Dispatch \/ Settle \/ Complete \/ Timeout
Spec == Init /\ [][Next]_vars
TypeOK == /\ state \in {"idle", "starting", "started", "unknown"}
          /\ enabled \in BOOLEAN /\ session \in BOOLEAN /\ pending \in BOOLEAN
          /\ lateDispatch \in BOOLEAN /\ lateDisclosure \in BOOLEAN
NoAdmissionDuringStartup == state = "starting" => ~session
FailedHostUnavailable == state = "unknown" => ~enabled
NoLateDispatch == ~lateDispatch
NoLateDisclosure == ~lateDisclosure
WitnessStarted == state # "started"
WitnessTimeout == state # "unknown"
WitnessOccupied == ~pending
=============================================================================
