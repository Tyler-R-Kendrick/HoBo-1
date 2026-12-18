------------------------ MODULE NativeWebSocketMapping ------------------------
EXTENDS Naturals
VARIABLES source, entry, grants, extra, allowed, mapped, inventory, badMap, used, badUse
vars == <<source, entry, grants, extra, allowed, mapped, inventory, badMap, used, badUse>>
Init == /\ source \in BOOLEAN /\ entry \in BOOLEAN /\ grants \in BOOLEAN
        /\ extra \in BOOLEAN /\ allowed \in BOOLEAN
        /\ mapped = FALSE /\ inventory = {} /\ badMap = FALSE
        /\ used = FALSE /\ badUse = FALSE
Map == /\ ~mapped /\ source /\ entry /\ grants /\ (~extra \/ allowed)
       /\ mapped' = TRUE
       /\ inventory' = IF extra THEN {"object", "pool"} ELSE {"object"}
       /\ badMap' = ~(source /\ entry /\ grants /\ (~extra \/ allowed))
       /\ UNCHANGED <<source, entry, grants, extra, allowed, used, badUse>>
Revoke == /\ source /\ source' = FALSE
          /\ UNCHANGED <<entry, grants, extra, allowed, mapped, inventory, badMap, used, badUse>>
Use == /\ mapped /\ source /\ ~used /\ used' = TRUE /\ badUse' = ~source
       /\ UNCHANGED <<source, entry, grants, extra, allowed, mapped, inventory, badMap>>
Next == Map \/ Revoke \/ Use
Spec == Init /\ [][Next]_vars
TypeOK == /\ source \in BOOLEAN /\ entry \in BOOLEAN /\ grants \in BOOLEAN
          /\ extra \in BOOLEAN /\ allowed \in BOOLEAN /\ mapped \in BOOLEAN
          /\ inventory \subseteq {"object", "pool"} /\ badMap \in BOOLEAN
          /\ used \in BOOLEAN /\ badUse \in BOOLEAN
VerifiedAtMapping == ~badMap
InventoryCoversPool == mapped => ("object" \in inventory /\ (extra => "pool" \in inventory))
NoUnverifiedUse == ~badUse
WitnessMappedPool == ~(mapped /\ extra)
WitnessRevoked == ~(mapped /\ ~source)
WitnessUsed == ~used
=============================================================================
