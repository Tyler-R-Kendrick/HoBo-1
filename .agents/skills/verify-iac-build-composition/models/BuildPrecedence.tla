----------------------------- MODULE BuildPrecedence -----------------------------
EXTENDS Naturals
CONSTANTS App, Local, External
Names == {App, Local, External}
Prerequisites(n) == CASE n = App -> {Local, External}
                      [] n = Local -> {External}
                      [] OTHER -> {}
VARIABLES pending, built, bad
vars == <<pending, built, bad>>
Init == /\ pending = Names /\ built = {} /\ bad = FALSE
Build(n) == /\ n \in pending /\ Prerequisites(n) \subseteq built
            /\ pending' = pending \ {n} /\ built' = built \cup {n}
            /\ bad' = (bad \/ ~(Prerequisites(n) \subseteq built))
Next == \E n \in Names: Build(n)
Spec == Init /\ [][Next]_vars
TypeOK == /\ pending \subseteq Names /\ built \subseteq Names /\ bad \in BOOLEAN
          /\ pending \cap built = {} /\ pending \cup built = Names
PrecedenceRespected == ~bad
WitnessComplete == pending # {}
=============================================================================
