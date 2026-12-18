------------------------- MODULE WebSocketCompositePorts -------------------------
EXTENDS Naturals
VARIABLES socketEpoch, storeEpoch, tokenSocket, tokenStore, bound, socketLive, storeLive, stale
vars == <<socketEpoch, storeEpoch, tokenSocket, tokenStore, bound, socketLive, storeLive, stale>>
Init == /\ socketEpoch = 0 /\ storeEpoch = 0 /\ tokenSocket = 0 /\ tokenStore = 0
        /\ bound = FALSE /\ socketLive = TRUE /\ storeLive = TRUE /\ stale = FALSE
StartBoth == /\ socketEpoch = 0 /\ storeEpoch = 0 /\ socketLive /\ storeLive
             /\ socketEpoch' = 1 /\ storeEpoch' = 1 /\ tokenSocket' = 1 /\ tokenStore' = 1
             /\ UNCHANGED <<bound, socketLive, storeLive, stale>>
RestartStore == /\ storeEpoch = 1 /\ ~bound /\ storeLive /\ storeEpoch' = 2
                /\ UNCHANGED <<socketEpoch, tokenSocket, tokenStore, bound, socketLive, storeLive, stale>>
Bind == /\ ~bound /\ tokenSocket = socketEpoch /\ tokenStore = storeEpoch
        /\ tokenSocket > 0 /\ socketLive /\ storeLive
        /\ bound' = TRUE /\ stale' = (tokenSocket # socketEpoch \/ tokenStore # storeEpoch)
        /\ UNCHANGED <<socketEpoch, storeEpoch, tokenSocket, tokenStore, socketLive, storeLive>>
Retire == /\ bound /\ (socketLive \/ storeLive) /\ socketLive' = FALSE /\ storeLive' = FALSE
          /\ UNCHANGED <<socketEpoch, storeEpoch, tokenSocket, tokenStore, bound, stale>>
Next == StartBoth \/ RestartStore \/ Bind \/ Retire
Spec == Init /\ [][Next]_vars
TypeOK == /\ socketEpoch \in 0..1 /\ storeEpoch \in 0..2 /\ tokenSocket \in 0..1 /\ tokenStore \in 0..1
          /\ bound \in BOOLEAN /\ socketLive \in BOOLEAN /\ storeLive \in BOOLEAN /\ stale \in BOOLEAN
CurrentAtBind == ~stale
StableAfterBind == bound => tokenStore = storeEpoch
CohortRetired == bound /\ (~socketLive \/ ~storeLive) => ~socketLive /\ ~storeLive
WitnessBound == ~bound
WitnessRetired == ~(bound /\ ~socketLive /\ ~storeLive)
=============================================================================
