-------------------------- MODULE WorkspaceCheckpoints --------------------------
EXTENDS Naturals, FiniteSets

CONSTANTS BuildBarrier, CompleteEvidence, RetainGate, IndependentScratch, NoBlindCache,
          ShareBuild, RespectCapacity
VARIABLES required, completedReceipt, receiptValid, build, started, passed, gatePassed,
          preferredScratch, unsafeStarts, staleCache, cachedPasses, workers, builds
vars == <<required, completedReceipt, receiptValid, build, started, passed, gatePassed,
          preferredScratch, unsafeStarts, staleCache, cachedPasses, workers, builds>>

Shards == {0, 1, 2}

Init ==
  /\ required \in SUBSET Shards
  /\ completedReceipt \in SUBSET Shards
  /\ receiptValid \in BOOLEAN
  /\ build = "pending"
  /\ started = {}
  /\ passed = {}
  /\ gatePassed = FALSE
  /\ preferredScratch \in {"outside", "checkout", "git-marker", "overlong"}
  /\ unsafeStarts = {}
  /\ staleCache \in BOOLEAN
  /\ cachedPasses = {}
  /\ workers \in {1, 2, 3}
  /\ builds = 0

Eligible == IF receiptValid /\ required \subseteq completedReceipt THEN required ELSE {}
Reused == IF receiptValid /\ (~CompleteEvidence \/ required \subseteq completedReceipt) THEN required ELSE {}
Needed == required \ Reused
Facts == <<required, completedReceipt, receiptValid, preferredScratch, staleCache, workers>>
Running == started \ (passed \cup cachedPasses)

Build(s) ==
  /\ build = "pending"
  /\ Needed # {}
  /\ build' = s
  /\ builds' = 1
  /\ UNCHANGED <<Facts, started, passed, gatePassed, unsafeStarts, cachedPasses>>

RepeatBuild ==
  /\ ~ShareBuild /\ build = "passed" /\ builds = 1 /\ Needed \ started # {}
  /\ builds' = 2
  /\ UNCHANGED <<Facts, build, started, passed, gatePassed, unsafeStarts, cachedPasses>>

Start(i) ==
  /\ i \in Needed \ started
  /\ build = "passed" \/ ~BuildBarrier
  /\ Cardinality(Running) < workers \/ ~RespectCapacity
  /\ started' = started \cup {i}
  /\ unsafeStarts' = IF IndependentScratch \/ preferredScratch = "outside"
                     THEN unsafeStarts ELSE unsafeStarts \cup {i}
  /\ UNCHANGED <<Facts, build, builds, passed, gatePassed, cachedPasses>>

Pass(i) ==
  /\ i \in started \ (passed \cup cachedPasses)
  /\ passed' = passed \cup {i}
  /\ UNCHANGED <<Facts, build, builds, started, gatePassed, unsafeStarts, cachedPasses>>

Replay(i) ==
  /\ staleCache /\ ~NoBlindCache
  /\ i \in started \ (passed \cup cachedPasses)
  /\ cachedPasses' = cachedPasses \cup {i}
  /\ UNCHANGED <<Facts, build, builds, started, passed, gatePassed, unsafeStarts>>

PassGate ==
  /\ ~gatePassed
  /\ gatePassed' = TRUE
  /\ UNCHANGED <<Facts, build, builds, started, passed, unsafeStarts, cachedPasses>>

Next == Build("passed") \/ Build("failed") \/ RepeatBuild \/ PassGate \/
        (\E i \in Shards : Start(i) \/ Pass(i) \/ Replay(i)) \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars

Success == Needed \subseteq (passed \cup cachedPasses) /\ (~RetainGate \/ gatePassed)
NoTestBeforeBuild == started # {} => build = "passed"
NoIncompleteCheckpoint == Reused \subseteq Eligible
NoUnsafeScratch == unsafeStarts = {}
NoStaleTestCache == cachedPasses = {}
OneSharedBuild == builds <= 1 /\ (Needed = {} => builds = 0)
WorkerCapacity == Cardinality(Running) <= workers
PreserveChecks == Success => gatePassed /\ required \subseteq (passed \cup Eligible)
================================================================================
