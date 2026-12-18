------------------------- MODULE RuntimeEffectFence -------------------------
EXTENDS Naturals
\* The host verifier is trusted to authenticate the effect and its captures.
\* These booleans model its answer and the independently checked bindings.
\* Dispatch abstracts the final authorization check, asynchronous state scan,
\* and provider start as one step. The host must fence authorization and the
\* plan throughout that interval; this model does not establish that fence.
VARIABLES source, identity, path, fingerprint, proof, checked, assessed, dispatched, unsafe, unsafeAssessment
vars == <<source, identity, path, fingerprint, proof, checked, assessed, dispatched, unsafe, unsafeAssessment>>
Valid == source /\ identity /\ path /\ fingerprint /\ proof
Init == /\ source = TRUE /\ identity = TRUE /\ path = TRUE
        /\ fingerprint = TRUE /\ proof = TRUE
        /\ checked = FALSE /\ assessed = FALSE /\ dispatched = FALSE
        /\ unsafe = FALSE /\ unsafeAssessment = FALSE
Inspect == /\ ~checked /\ Valid /\ checked' = TRUE
           /\ UNCHANGED <<source, identity, path, fingerprint, proof, assessed, dispatched, unsafe, unsafeAssessment>>
Revoke == /\ ~dispatched
          /\ \/ /\ source /\ source' = FALSE /\ UNCHANGED <<identity, path, fingerprint, proof>>
             \/ /\ identity /\ identity' = FALSE /\ UNCHANGED <<source, path, fingerprint, proof>>
             \/ /\ path /\ path' = FALSE /\ UNCHANGED <<source, identity, fingerprint, proof>>
             \/ /\ fingerprint /\ fingerprint' = FALSE /\ UNCHANGED <<source, identity, path, proof>>
             \/ /\ proof /\ proof' = FALSE /\ UNCHANGED <<source, identity, path, fingerprint>>
          /\ UNCHANGED <<checked, assessed, dispatched, unsafe, unsafeAssessment>>
Assess == /\ checked /\ ~assessed /\ ~dispatched /\ Valid
          /\ assessed' = TRUE /\ unsafeAssessment' = ~Valid
          /\ UNCHANGED <<source, identity, path, fingerprint, proof, checked, dispatched, unsafe>>
Dispatch == /\ checked /\ ~dispatched /\ Valid
            /\ dispatched' = TRUE /\ unsafe' = ~Valid
            /\ UNCHANGED <<source, identity, path, fingerprint, proof, checked, assessed, unsafeAssessment>>
Next == Inspect \/ Revoke \/ Assess \/ Dispatch
Spec == Init /\ [][Next]_vars
TypeOK == /\ source \in BOOLEAN /\ identity \in BOOLEAN /\ path \in BOOLEAN
          /\ fingerprint \in BOOLEAN /\ proof \in BOOLEAN
          /\ checked \in BOOLEAN /\ assessed \in BOOLEAN /\ dispatched \in BOOLEAN
          /\ unsafe \in BOOLEAN /\ unsafeAssessment \in BOOLEAN
NoUnsafeDispatch == ~unsafe
NoUnsafeAssessment == ~unsafeAssessment
WitnessDispatch == ~dispatched
WitnessAssessment == ~assessed
WitnessRevokedAfterInspection == ~(checked /\ ~proof /\ ~dispatched)
=============================================================================
