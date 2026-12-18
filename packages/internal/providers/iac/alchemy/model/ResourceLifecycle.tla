----------------------- MODULE ResourceLifecycle -----------------------
EXTENDS Naturals
VARIABLES mutable, priorMutable, sameType, priorState, renamed, destroy, action, phase
vars == <<mutable, priorMutable, sameType, priorState, renamed, destroy, action, phase>>
Actions == {"create", "noop", "update", "adopted", "replace", "delete", "orphaned"}
Init == /\ mutable \in BOOLEAN /\ priorMutable \in BOOLEAN /\ sameType \in BOOLEAN
        /\ priorState \in BOOLEAN /\ renamed \in BOOLEAN /\ destroy \in BOOLEAN
        /\ action \in Actions /\ phase = "pending"
Safe == /\ mutable \/ (~destroy /\ (action = "noop" \/ (action = "create" /\ ~priorState)) /\ ~renamed)
        /\ ~priorState \/ sameType \/ priorMutable
Decide == /\ phase = "pending" /\ phase' = IF Safe THEN "approved" ELSE "refused"
          /\ UNCHANGED <<mutable, priorMutable, sameType, priorState, renamed, destroy, action>>
Spec == Init /\ [][Decide]_vars
TypeOK == /\ mutable \in BOOLEAN /\ priorMutable \in BOOLEAN /\ sameType \in BOOLEAN
          /\ priorState \in BOOLEAN /\ renamed \in BOOLEAN /\ destroy \in BOOLEAN
          /\ action \in Actions /\ phase \in {"pending", "approved", "refused"}
RetainedStaysRetained == phase = "approved" /\ ~mutable =>
  ~destroy /\ (action = "noop" \/ (action = "create" /\ ~priorState)) /\ ~renamed
PriorRetainedKeepsType == phase = "approved" /\ priorState /\ ~priorMutable => sameType
WitnessMutableUpdate == ~(phase = "approved" /\ mutable /\ action = "update" /\ sameType)
WitnessRetainedDelete == ~(phase = "refused" /\ ~mutable /\ action = "delete")
=============================================================================
