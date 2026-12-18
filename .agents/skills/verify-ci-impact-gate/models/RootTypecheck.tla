---------------------------- MODULE RootTypecheck ----------------------------
EXTENDS FiniteSets

CONSTANTS RequireCold, RequireClosure, RequireNative, RequireBatch, RequireRoot
VARIABLES eligible, closed, passed
vars == <<eligible, closed, passed>>

Stages == {"native", "tsrs", "root", "full-turbo"}
Init ==
  /\ eligible \in BOOLEAN
  /\ closed \in BOOLEAN
  /\ passed \in SUBSET Stages
Next == UNCHANGED vars
Spec == Init /\ [][Next]_vars

Batch == (eligible \/ ~RequireCold) /\ (closed \/ ~RequireClosure)
Ready == ("native" \in passed \/ ~RequireNative)
         /\ ("tsrs" \in passed \/ ~RequireBatch)
Accepted == IF Batch THEN Ready /\ ("root" \in passed \/ ~RequireRoot)
            ELSE "full-turbo" \in passed

ColdOnly == Batch => eligible
ClosedGraph == Batch => closed
Prerequisites == (Batch /\ Accepted) => {"native", "tsrs"} \subseteq passed
FreshRoot == (Batch /\ Accepted) => "root" \in passed
Fallback == (~eligible \/ ~closed) => (Accepted <=> "full-turbo" \in passed)
Complete == (eligible /\ closed /\ Stages \ {"full-turbo"} \subseteq passed) => Accepted
=============================================================================
