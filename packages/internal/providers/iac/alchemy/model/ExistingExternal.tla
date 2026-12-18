--------------------------- MODULE ExistingExternal ---------------------------
EXTENDS FiniteSets
Configs == {"a", "b"}
VARIABLES declared, offered, mapVerified, dispatchVerified, disclosureVerified,
          checkSucceeded, phase
vars == <<declared, offered, mapVerified, dispatchVerified, disclosureVerified,
          checkSucceeded, phase>>
Init == /\ declared \in Configs /\ offered \in Configs
        /\ mapVerified \in BOOLEAN /\ dispatchVerified \in BOOLEAN
        /\ disclosureVerified \in BOOLEAN /\ checkSucceeded \in BOOLEAN
        /\ phase = "initial"
Map == /\ phase = "initial"
       /\ phase' = IF declared = offered /\ mapVerified THEN "mapped" ELSE "rejected"
       /\ UNCHANGED <<declared, offered, mapVerified, dispatchVerified,
                      disclosureVerified, checkSucceeded>>
Check == /\ phase = "mapped"
         /\ phase' = IF dispatchVerified /\ disclosureVerified /\ checkSucceeded
                     THEN "reachable" ELSE "unavailable"
         /\ UNCHANGED <<declared, offered, mapVerified, dispatchVerified,
                        disclosureVerified, checkSucceeded>>
Next == Map \/ Check
Spec == Init /\ [][Next]_vars
SafeReachability == phase = "reachable" => /\ declared = offered /\ mapVerified
                                            /\ dispatchVerified /\ disclosureVerified
                                            /\ checkSucceeded
ReachableWitness == ~(phase = "reachable")
=============================================================================
