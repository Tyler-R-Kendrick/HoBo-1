--------------------------- MODULE ColdMergeGate ---------------------------
EXTENDS Naturals, FiniteSets

CONSTANTS RequireIdentity, HonorCache, RequireBuild, RequireToolchain,
          RequireContracts, RequireActionLock, RequirePlugin, EnforceDeadline
VARIABLES identity, tiers, passed, elapsed
vars == <<identity, tiers, passed, elapsed>>

Setup == {"checkout", "frozen-install", "workspace-prepare"}
Build == {"compile", "generated-files", "bundle"}
Contracts == {"runner", "fabric"}
Stages == Setup \cup Build \cup Contracts \cup {"toolchain", "action-lock", "plugin"}
Deadline == 59

Init ==
  /\ identity \in {"same", "changed", "unknown"}
  /\ tiers \in SUBSET {"local", "remote"}
  /\ passed \in SUBSET Stages
  /\ elapsed \in {Deadline - 1, Deadline, Deadline + 1}
Next == UNCHANGED vars
Spec == Init /\ [][Next]_vars

Scoped == identity = "same" \/ ~RequireIdentity
Direct == Scoped /\ (tiers = {} \/ ~HonorCache)
CanCheckBundle == Direct /\ (Build \subseteq passed \/ ~RequireBuild)
                  /\ ("toolchain" \in passed \/ ~RequireToolchain)
Reported == CanCheckBundle /\ Setup \subseteq passed
            /\ (Contracts \subseteq passed \/ ~RequireContracts)
            /\ ("action-lock" \in passed \/ ~RequireActionLock)
            /\ ("plugin" \in passed \/ ~RequirePlugin)
            /\ (elapsed < Deadline \/ ~EnforceDeadline)

TrustedScope == Scoped => identity = "same"
UsesCache == Direct => tiers = {}
CheckedGeneratedFiles == CanCheckBundle => Build \subseteq passed
VersionToolReady == CanCheckBundle => "toolchain" \in passed
ContractBarrier == Reported => Contracts \subseteq passed
ActionLockBarrier == Reported => "action-lock" \in passed
PluginBarrier == Reported => "plugin" \in passed
TimeBudget == Reported => elapsed < Deadline
CompleteWithinBudget == (identity = "same" /\ tiers = {} /\ passed = Stages
                         /\ elapsed < Deadline) => Reported
=============================================================================
