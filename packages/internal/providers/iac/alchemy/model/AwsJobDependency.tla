---------------------- MODULE AwsJobDependency ----------------------
EXTENDS Naturals
VARIABLES identity, authorized, roleValid, active, phase, outcome, invalidDispatch, invalidDisclosure
vars == <<identity, authorized, roleValid, active, phase, outcome, invalidDispatch, invalidDisclosure>>
Init == /\ identity \in {"mapped", "other"} /\ authorized \in BOOLEAN /\ roleValid \in BOOLEAN /\ active = TRUE
        /\ phase = "idle" /\ outcome = "none" /\ invalidDispatch = FALSE /\ invalidDisclosure = FALSE
Dispatch == /\ phase = "idle" /\ identity = "mapped" /\ authorized /\ roleValid /\ active
            /\ phase' = "pending" /\ invalidDispatch' = (identity # "mapped" \/ ~authorized \/ ~roleValid \/ ~active)
            /\ UNCHANGED <<identity, authorized, roleValid, active, outcome, invalidDisclosure>>
ChangeIdentity == /\ identity = "mapped" /\ identity' = "other"
                  /\ UNCHANGED <<authorized, roleValid, active, phase, outcome, invalidDispatch, invalidDisclosure>>
Withdraw == /\ authorized /\ authorized' = FALSE
            /\ UNCHANGED <<identity, roleValid, active, phase, outcome, invalidDispatch, invalidDisclosure>>
Close == /\ active /\ active' = FALSE
         /\ UNCHANGED <<identity, authorized, roleValid, phase, outcome, invalidDispatch, invalidDisclosure>>
Complete == /\ phase = "pending" /\ identity = "mapped" /\ authorized /\ active
            /\ phase' = "done" /\ outcome' = "completed"
            /\ invalidDisclosure' = (identity # "mapped" \/ ~authorized \/ ~active)
            /\ UNCHANGED <<identity, authorized, roleValid, active, invalidDispatch>>
Unknown == /\ phase = "pending" /\ phase' = "done" /\ outcome' = "unknown"
           /\ UNCHANGED <<identity, authorized, roleValid, active, invalidDispatch, invalidDisclosure>>
Next == Dispatch \/ ChangeIdentity \/ Withdraw \/ Close \/ Complete \/ Unknown
Spec == Init /\ [][Next]_vars
TypeOK == /\ identity \in {"mapped", "other"} /\ authorized \in BOOLEAN /\ roleValid \in BOOLEAN /\ active \in BOOLEAN
          /\ phase \in {"idle", "pending", "done"} /\ outcome \in {"none", "completed", "unknown"}
          /\ invalidDispatch \in BOOLEAN /\ invalidDisclosure \in BOOLEAN
ExactDispatch == ~invalidDispatch
NoStaleDisclosure == ~invalidDisclosure
WitnessCompleted == outcome # "completed"
WitnessUnknown == outcome # "unknown"
=============================================================================
