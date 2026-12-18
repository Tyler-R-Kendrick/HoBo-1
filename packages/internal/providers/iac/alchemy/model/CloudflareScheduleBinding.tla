------------------- MODULE CloudflareScheduleBinding -------------------
EXTENDS Naturals
VARIABLES sourceBefore, targetBefore, cronBefore, approved,
          sourceAfter, targetAfter, cronAfter, mapped
vars == <<sourceBefore, targetBefore, cronBefore, approved,
          sourceAfter, targetAfter, cronAfter, mapped>>
Init == /\ sourceBefore \in BOOLEAN /\ targetBefore \in BOOLEAN
        /\ cronBefore \in BOOLEAN /\ approved \in BOOLEAN
        /\ sourceAfter \in BOOLEAN /\ targetAfter \in BOOLEAN
        /\ cronAfter \in BOOLEAN /\ mapped = FALSE
Map == /\ ~mapped /\ sourceBefore /\ targetBefore /\ cronBefore
       /\ approved /\ sourceAfter /\ targetAfter /\ cronAfter
       /\ mapped' = TRUE
       /\ UNCHANGED <<sourceBefore, targetBefore, cronBefore, approved,
                      sourceAfter, targetAfter, cronAfter>>
Next == Map
Spec == Init /\ [][Next]_vars
TypeOK == /\ sourceBefore \in BOOLEAN /\ targetBefore \in BOOLEAN
          /\ cronBefore \in BOOLEAN /\ approved \in BOOLEAN
          /\ sourceAfter \in BOOLEAN /\ targetAfter \in BOOLEAN
          /\ cronAfter \in BOOLEAN /\ mapped \in BOOLEAN
MappingVerified == mapped => /\ sourceBefore /\ targetBefore /\ cronBefore
                            /\ approved /\ sourceAfter /\ targetAfter /\ cronAfter
WitnessMapped == ~mapped
=============================================================================
