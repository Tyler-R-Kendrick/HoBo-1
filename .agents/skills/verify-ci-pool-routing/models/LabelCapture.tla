---------------------------- MODULE LabelCapture ----------------------------
EXTENDS Naturals, FiniteSets

CONSTANTS
    HostedImages,
    SelfHostedLabels,
    CaptureLabels,
    MergeGroupRequests,
    PullRequestRequests,
    MaxQueue,
    MaxRunners,
    Mutation

Events == {"merge_group", "pull_request"}

Labels == HostedImages \cup SelfHostedLabels

MergeGroupAsks ==
    IF Mutation \in {"merge-group-asks-capture-label", "guard-in-base-route-only"}
       THEN MergeGroupRequests \cup {"ubuntu-24.04"}
       ELSE MergeGroupRequests

Registers ==
    IF Mutation = "pool-registers-box-free-label"
       THEN CaptureLabels \cup {"ubuntu-26.04"}
       ELSE CaptureLabels

PreflightRejects(l) ==
    IF Mutation = "preflight-checks-any-label" THEN TRUE ELSE l \in HostedImages

Requests ==
    [e \in Events |-> IF e = "merge_group" THEN MergeGroupAsks ELSE PullRequestRequests]

ASSUME
    /\ HostedImages \cap SelfHostedLabels = {}
    /\ CaptureLabels \subseteq Labels
    /\ "ubuntu-24.04" \in HostedImages /\ "ubuntu-26.04" \in HostedImages
    /\ \A e \in Events : Requests[e] \subseteq Labels /\ Requests[e] # {}
    /\ MaxQueue \in Nat \ {0}
    /\ MaxRunners \in Nat \ {0}
    /\ Mutation \in {"none", "merge-group-asks-capture-label", "guard-in-base-route-only",
                     "pool-registers-box-free-label", "preflight-checks-any-label"}

Jobs == Events \X Labels

VARIABLES queue, captureRunners, rejected

vars == <<queue, captureRunners, rejected>>

TypeOK ==
    /\ queue \subseteq Jobs
    /\ captureRunners \subseteq Registers
    /\ rejected \subseteq Events

Init ==
    /\ queue = {}
    /\ captureRunners = {}
    /\ rejected = {}

Arrive(e, l) ==
    /\ l \in Requests[e]
    /\ <<e, l>> \notin queue
    /\ Cardinality(queue) < MaxQueue
    /\ queue' = queue \cup {<<e, l>>}
    /\ UNCHANGED <<captureRunners, rejected>>

Register(j) ==
    /\ j[2] \in Registers
    /\ Cardinality(captureRunners) < MaxRunners
    /\ captureRunners' = captureRunners \cup {j[2]}
    /\ UNCHANGED <<queue, rejected>>

AssignCaptureRunner(j, r) ==
    /\ j[2] = r
    /\ queue' = queue \ {j}
    /\ captureRunners' = captureRunners \ {r}
    /\ rejected' = IF PreflightRejects(j[2]) THEN rejected \cup {j[1]} ELSE rejected

AssignHosted(j) ==
    /\ j[2] \in HostedImages
    /\ queue' = queue \ {j}
    /\ UNCHANGED <<captureRunners, rejected>>

AssignSelfHosted(j) ==
    /\ j[2] \in SelfHostedLabels
    /\ queue' = queue \ {j}
    /\ UNCHANGED <<captureRunners, rejected>>

Next ==
    \/ \E e \in Events, l \in Labels : Arrive(e, l)
    \/ \E j \in queue : Register(j)
    \/ \E j \in queue, r \in captureRunners : AssignCaptureRunner(j, r)
    \/ \E j \in queue : AssignHosted(j) \/ AssignSelfHosted(j)

Spec == Init /\ [][Next]_vars

MergeGroupNeverRejected == "merge_group" \notin rejected

MergeGroupLabelsUncaptured ==
    \A j \in queue : j[1] = "merge_group" => ~(j[2] \in Registers /\ PreflightRejects(j[2]))

PullRequestsStillServed ==
    \A j \in queue : j[1] = "pull_request" /\ j[2] \in CaptureLabels => j[2] \in Registers
=============================================================================
