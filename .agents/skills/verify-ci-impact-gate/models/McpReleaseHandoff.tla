---------------------------- MODULE McpReleaseHandoff ----------------------------
EXTENDS FiniteSets
CONSTANTS VerifyCli, RequireChecks, SkipWorkspaceSetup, VerifyLoadedImage, ReuseMatchingImage
CONSTANT PreserveHostedPins
VARIABLES receipt, sdk, cached, loadResult, hosted, pins, source, built, checked, published, setup
vars == <<receipt, sdk, cached, loadResult, hosted, pins, source, built, checked, published, setup>>

Receipts == {"missing", "stale", "corrupt", "verified"}
Checks == {"config", "version"}
HostedPins == {"source", "mise-version", "lock-sidecars"}
Init ==
  /\ receipt \in Receipts
  /\ sdk \in BOOLEAN
  /\ cached \in {"missing", "stale", "matching"}
  /\ loadResult \in {"matching", "other"}
  /\ hosted \in BOOLEAN
  /\ pins = (IF PreserveHostedPins THEN HostedPins ELSE {"source"})
  /\ source = "none"
  /\ built = FALSE
  /\ checked = {}
  /\ published = FALSE
  /\ setup = FALSE

Prepare ==
  /\ ~SkipWorkspaceSetup /\ ~setup /\ ~built
  /\ setup' = TRUE
  /\ UNCHANGED <<receipt, sdk, cached, loadResult, hosted, pins, source, built, checked, published>>
Load ==
  /\ source = "none"
  /\ receipt = "verified" \/ ~VerifyCli
  /\ IF cached = "matching" /\ ReuseMatchingImage THEN source' = "cache"
     ELSE /\ loadResult = "matching" \/ ~VerifyLoadedImage
          /\ source' = "loaded"
  /\ UNCHANGED <<receipt, sdk, cached, loadResult, hosted, pins, built, checked, published, setup>>
Build ==
  /\ ~built /\ source # "none"
  /\ SkipWorkspaceSetup \/ setup
  /\ ~hosted \/ HostedPins \subseteq pins
  /\ built' = TRUE
  /\ UNCHANGED <<receipt, sdk, cached, loadResult, hosted, pins, source, checked, published, setup>>
Check(check) ==
  /\ built /\ check \in Checks \ checked
  /\ checked' = checked \cup {check}
  /\ UNCHANGED <<receipt, sdk, cached, loadResult, hosted, pins, source, built, published, setup>>
Publish ==
  /\ built /\ ~published
  /\ checked = Checks \/ ~RequireChecks
  /\ published' = TRUE
  /\ UNCHANGED <<receipt, sdk, cached, loadResult, hosted, pins, source, built, checked, setup>>

Next == Prepare \/ Load \/ Build \/ (\E check \in Checks : Check(check)) \/ Publish
Spec == Init /\ [][Next]_vars
VerifiedCli == built => receipt = "verified"
PreservesLiveChecks == published => checked = Checks
NoWorkspaceSetup == ~setup
MatchingImage == source = "loaded" => loadResult = "matching"
MaximalImageReuse == receipt = "verified" /\ cached = "matching" /\ source # "none" => source = "cache"
HostedRunnerCanBuild == hosted /\ receipt = "verified" => HostedPins \subseteq pins
==================================================================================
