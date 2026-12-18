----------------------------- MODULE ImpactGate -----------------------------
EXTENDS Naturals, FiniteSets

CONSTANTS CheckSubset, KeepGate, UniqueShard, RequireKnownDiff, RequireReconstruction
VARIABLES queueDelta, prDelta, known, evidence, reconstructed, shardCount
vars == <<queueDelta, prDelta, known, evidence, reconstructed, shardCount>>

Paths == {"workspace-input", "script-input", "release-integration-input"}
Shared == {"workspace", "scripts", "release-integration"}
Gate == "merge-gate"
Checks == Shared \cup {Gate}
Depends(check) ==
  CASE check = "workspace" -> {"workspace-input"}
    [] check = "scripts" -> {"workspace-input", "script-input"}
    [] check = "release-integration" -> {"workspace-input", "release-integration-input"}
Affected(delta) == {check \in Shared : Depends(check) \cap delta # {}}

Init ==
  /\ queueDelta \in SUBSET Paths
  /\ prDelta \in SUBSET Paths
  /\ known \in BOOLEAN
  /\ evidence \in BOOLEAN
  /\ reconstructed \in BOOLEAN
  /\ shardCount \in 1..3
Next == UNCHANGED vars
Spec == Init /\ [][Next]_vars

CanReuse == known /\ evidence /\ (prDelta \subseteq queueDelta)
Reuse == known /\ evidence /\ (~CheckSubset \/ prDelta \subseteq queueDelta)
Before == {Gate} \cup (IF known THEN Affected(queueDelta) ELSE Shared)
Covered ==
  IF CanReuse THEN {check \in Shared : Depends(check) \cap prDelta = {}}
  ELSE {}
Selected ==
  (IF KeepGate THEN {Gate} ELSE {})
    \cup (IF Reuse THEN Affected(prDelta)
          ELSE IF ~RequireKnownDiff THEN Affected(queueDelta)
          ELSE Before \cap Shared)

Safe(plan) == Before \subseteq (plan \cup Covered)
Sound == Safe(Selected)
WorkCannotGrow == Selected \subseteq Before
MinimumWork == \A alternative \in SUBSET Checks :
                 Safe(alternative) => Selected \subseteq alternative

SettingsOnly == known /\ evidence /\ queueDelta # {} /\ prDelta # {}
                /\ queueDelta \cap prDelta = {}
DriftCredit ==
  IF SettingsOnly /\ (reconstructed \/ ~RequireReconstruction)
  THEN {"affected-checks"}
  ELSE {}
ReconstructionSafe ==
  /\ DriftCredit \cap Checks = {}
  /\ DriftCredit # {} => SettingsOnly /\ reconstructed

Rank(check) == CASE check = Gate -> 0
                 [] check = "scripts" -> 1
                 [] check = "release-integration" -> 2
                 [] check = "workspace" -> 3
Shard(i) == {check \in Selected :
               Rank(check) % shardCount = i \/ (~UniqueShard /\ i = 0)}
Shards == {Shard(i) : i \in 0..(shardCount - 1)}
ExactOnce ==
  /\ UNION Shards = Selected
  /\ \A first, second \in 0..(shardCount - 1) :
       first # second => Shard(first) \cap Shard(second) = {}
=============================================================================
