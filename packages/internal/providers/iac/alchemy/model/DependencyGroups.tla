----------------------- MODULE DependencyGroups -----------------------
EXTENDS Naturals
VARIABLES target, declared, state, exposed
vars == <<target, declared, state, exposed>>
Init == /\ target \in {"owner", "alias", "other"}
        /\ declared \in BOOLEAN /\ state = "idle" /\ exposed = {}
Deliver == /\ state = "idle" /\ declared
           /\ state' = "done"
           /\ exposed' = CASE target = "owner" -> {"primary", "companion"}
                            [] target = "alias" -> {"primary"}
                            [] OTHER -> {"other"}
           /\ UNCHANGED <<target, declared>>
Next == Deliver
Spec == Init /\ [][Next]_vars
TypeOK == /\ target \in {"owner", "alias", "other"} /\ declared \in BOOLEAN
          /\ state \in {"idle", "done"} /\ exposed \subseteq {"primary", "companion", "other"}
DeclaredOnly == state = "done" => declared
AliasOnlyPrimary == target = "alias" => exposed \subseteq {"primary"}
NoForeignResources == target = "other" => exposed \subseteq {"other"}
FullOwnerGroup == (state = "done" /\ target = "owner") => exposed = {"primary", "companion"}
WitnessOwner == ~(state = "done" /\ target = "owner")
WitnessAlias == ~(state = "done" /\ target = "alias")
WitnessOther == ~(state = "done" /\ target = "other")
=============================================================================
