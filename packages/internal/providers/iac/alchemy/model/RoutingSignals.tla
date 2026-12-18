---- MODULE RoutingSignals ----
EXTENDS Naturals, FiniteSets
CONSTANTS MaxRevision, MaxObserved
VARIABLES phase, revision, observed, issued, settled
vars == <<phase,revision,observed,issued,settled>>
Revisions == 1..MaxRevision
Init == /\ phase = "Idle" /\ revision = 0 /\ observed = 0
        /\ issued = {} /\ settled = {}
Observe(r,t,optimal) ==
 /\ phase # "Pending"
 /\ r > revision /\ t >= observed
 /\ revision' = r /\ observed' = t
 /\ phase' = IF optimal THEN "Pending" ELSE "Held"
 /\ issued' = IF optimal THEN issued \cup {r} ELSE issued
 /\ UNCHANGED settled
Resolve(r,success) ==
 /\ phase = "Pending" /\ r = revision
 /\ phase' = IF success THEN "Applied" ELSE "Held"
 /\ settled' = settled \cup {r}
 /\ UNCHANGED <<revision,observed,issued>>
Next == \/ \E r \in Revisions,t \in 0..MaxObserved,b \in BOOLEAN : Observe(r,t,b)
        \/ \E r \in Revisions,b \in BOOLEAN : Resolve(r,b)
Spec == Init /\ [][Next]_vars
SingleFlight == issued \ settled = (IF phase = "Pending" THEN {revision} ELSE {})
Authorized == settled \subseteq issued /\ (phase = "Applied" => revision \in settled)
NoReplay == \A k \in issued : k <= revision
Monotone == [][revision' >= revision /\ observed' >= observed]_vars
NoDuplicate == [][issued' # issued => Cardinality(issued') = Cardinality(issued)+1 /\ revision' > revision]_vars
Respond == \E b \in BOOLEAN : Resolve(revision,b)
FairSettlement == WF_vars(Respond) => (\A r \in Revisions : (r \in issued) ~> (r \in settled))
====
