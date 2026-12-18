-------------------- MODULE CloudflareContainerMapping --------------------
EXTENDS Naturals
VARIABLES pinned, privatePort, validEnv, standalone, mapped, imagePreserved, portPreserved, envPreserved
vars == <<pinned, privatePort, validEnv, standalone, mapped, imagePreserved, portPreserved, envPreserved>>
Init == /\ pinned \in BOOLEAN /\ privatePort \in BOOLEAN
        /\ validEnv \in BOOLEAN /\ standalone \in BOOLEAN
        /\ mapped = FALSE /\ imagePreserved = FALSE
        /\ portPreserved = FALSE /\ envPreserved = FALSE
Map == /\ ~mapped /\ pinned /\ privatePort /\ validEnv /\ standalone
       /\ mapped' = TRUE /\ imagePreserved' = TRUE
       /\ portPreserved' = TRUE /\ envPreserved' = TRUE
       /\ UNCHANGED <<pinned, privatePort, validEnv, standalone>>
Next == Map
Spec == Init /\ [][Next]_vars
SafeMapping == mapped => /\ pinned /\ privatePort /\ validEnv /\ standalone
                         /\ imagePreserved /\ portPreserved /\ envPreserved
WitnessMapped == ~mapped
=============================================================================
