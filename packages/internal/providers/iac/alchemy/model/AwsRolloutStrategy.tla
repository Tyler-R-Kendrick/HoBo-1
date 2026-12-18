----------------------- MODULE AwsRolloutStrategy -----------------------
EXTENDS Integers
Durations == {-1, 0, 1, 1440, 1441}
Growths == {0, 1, 25, 100, 101}
Bakes == {-1, 0, 1440, 1441}
VARIABLES selected, duration, growth, bake, grants, dependencies, mapped, resources
vars == <<selected, duration, growth, bake, grants, dependencies, mapped, resources>>
Valid == /\ duration >= 0 /\ duration <= 1440
         /\ growth >= 1 /\ growth <= 100
         /\ bake >= 0 /\ bake <= 1440
         /\ (duration # 0 \/ growth = 100)
Init == /\ selected \in BOOLEAN /\ duration \in Durations
        /\ growth \in Growths /\ bake \in Bakes
        /\ grants \in BOOLEAN /\ dependencies \in BOOLEAN
        /\ mapped = FALSE /\ resources = 0
Map == /\ ~mapped /\ selected /\ Valid /\ ~grants /\ ~dependencies
       /\ mapped' = TRUE /\ resources' = 1
       /\ UNCHANGED <<selected, duration, growth, bake, grants, dependencies>>
Next == Map
Spec == Init /\ [][Next]_vars
TypeOK == /\ selected \in BOOLEAN /\ duration \in Durations
          /\ growth \in Growths /\ bake \in Bakes
          /\ grants \in BOOLEAN /\ dependencies \in BOOLEAN
          /\ mapped \in BOOLEAN /\ resources \in {0, 1}
SafeMapping == mapped => /\ selected /\ Valid /\ ~grants /\ ~dependencies
                         /\ resources = 1
NoPhantomResource == ~mapped => resources = 0
WitnessMapped == ~mapped
=============================================================================
