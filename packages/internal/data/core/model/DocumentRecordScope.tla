------------------------- MODULE DocumentRecordScope -------------------------
EXTENDS Naturals
VARIABLES allowed, verified, active, state, dispatched, badDispatch, badDisclosure
vars == <<allowed, verified, active, state, dispatched, badDispatch, badDisclosure>>
Init == /\ allowed \in BOOLEAN /\ verified \in BOOLEAN /\ active = TRUE
        /\ state = "idle" /\ dispatched = FALSE
        /\ badDispatch = FALSE /\ badDisclosure = FALSE
Dispatch == /\ state = "idle" /\ allowed /\ verified /\ active
            /\ state' = "pending" /\ dispatched' = TRUE
            /\ badDispatch' = (~allowed \/ ~verified \/ ~active)
            /\ UNCHANGED <<allowed, verified, active, badDisclosure>>
Revoke == /\ active /\ active' = FALSE
          /\ UNCHANGED <<allowed, verified, state, dispatched, badDispatch, badDisclosure>>
Withdraw == /\ verified /\ verified' = FALSE
            /\ UNCHANGED <<allowed, active, state, dispatched, badDispatch, badDisclosure>>
Disclose == /\ state = "pending" /\ allowed /\ verified /\ active
            /\ state' = "known" /\ badDisclosure' = (~allowed \/ ~verified \/ ~active)
            /\ UNCHANGED <<allowed, verified, active, dispatched, badDispatch>>
Unknown == /\ state = "pending" /\ (~allowed \/ ~verified \/ ~active)
           /\ state' = "unknown"
           /\ UNCHANGED <<allowed, verified, active, dispatched, badDispatch, badDisclosure>>
Next == Dispatch \/ Revoke \/ Withdraw \/ Disclose \/ Unknown
Spec == Init /\ [][Next]_vars
TypeOK == /\ allowed \in BOOLEAN /\ verified \in BOOLEAN /\ active \in BOOLEAN
          /\ dispatched \in BOOLEAN /\ badDispatch \in BOOLEAN /\ badDisclosure \in BOOLEAN
          /\ state \in {"idle", "pending", "known", "unknown"}
NoDeniedDispatch == ~badDispatch
NoDeniedDisclosure == ~badDisclosure
KnownWasDispatched == state = "known" => dispatched
WitnessRevokedPending == ~(dispatched /\ ~active /\ state = "unknown")
WitnessKnown == state # "known"
=============================================================================
