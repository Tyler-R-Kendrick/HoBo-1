----------------------------- MODULE TrainingPrng -----------------------------
EXTENDS Integers
CONSTANTS ValidateSeed
VARIABLES seedValid, initial, phase, state, draws
vars == <<seedValid, initial, phase, state, draws>>
Init == /\ seedValid \in BOOLEAN /\ initial \in 0..3 /\ phase = "new"
        /\ state = initial /\ draws = 0
Start == /\ phase = "new"
         /\ phase' = IF seedValid \/ ~ValidateSeed THEN "ready" ELSE "refused"
         /\ UNCHANGED <<seedValid, initial, state, draws>>
Draw == /\ phase = "ready" /\ draws < 3
        /\ state' = (state + 1) % 4
        /\ draws' = draws + 1 /\ UNCHANGED <<seedValid, initial, phase>>
Wait == UNCHANGED vars
Next == Start \/ Draw \/ Wait
Spec == Init /\ [][Next]_vars
TypeOK == /\ seedValid \in BOOLEAN /\ initial \in 0..3 /\ phase \in {"new", "ready", "refused"}
          /\ state \in 0..3 /\ draws \in 0..3
InvalidSeedRefused == seedValid \/ phase # "ready"
=============================================================================
