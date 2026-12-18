----------------------- MODULE NativeWebSocketKvMapping -----------------------
EXTENDS Naturals
VARIABLES valid, dependency, grants, storeMapped, socketMapped, storeObject, socketObject, stale
vars == <<valid, dependency, grants, storeMapped, socketMapped, storeObject, socketObject, stale>>
Init == /\ valid \in BOOLEAN /\ dependency \in BOOLEAN /\ grants \in BOOLEAN
        /\ storeMapped = FALSE /\ socketMapped = FALSE
        /\ storeObject = 0 /\ socketObject = 0 /\ stale = FALSE
MapStore == /\ ~storeMapped /\ valid /\ dependency /\ grants
            /\ storeMapped' = TRUE /\ storeObject' = 1
            /\ UNCHANGED <<valid, dependency, grants, socketMapped, socketObject, stale>>
MapSocket == /\ storeMapped /\ ~socketMapped /\ valid /\ dependency /\ grants
             /\ socketMapped' = TRUE /\ socketObject' = storeObject
             /\ stale' = ~(valid /\ dependency /\ grants)
             /\ UNCHANGED <<valid, dependency, grants, storeMapped, storeObject>>
Revoke == /\ valid /\ valid' = FALSE
          /\ UNCHANGED <<dependency, grants, storeMapped, socketMapped, storeObject, socketObject, stale>>
LoseDependency == /\ dependency /\ dependency' = FALSE
                  /\ UNCHANGED <<valid, grants, storeMapped, socketMapped, storeObject, socketObject, stale>>
Next == MapStore \/ MapSocket \/ Revoke \/ LoseDependency
Spec == Init /\ [][Next]_vars
TypeOK == /\ valid \in BOOLEAN /\ dependency \in BOOLEAN /\ grants \in BOOLEAN
          /\ storeMapped \in BOOLEAN /\ socketMapped \in BOOLEAN
          /\ storeObject \in 0..1 /\ socketObject \in 0..2 /\ stale \in BOOLEAN
OneObject == socketMapped => storeMapped /\ socketObject = storeObject
VerifiedSocket == ~stale
WitnessShared == ~socketMapped
WitnessRevokedBeforeSocket == ~(storeMapped /\ ~valid /\ ~socketMapped)
=============================================================================
