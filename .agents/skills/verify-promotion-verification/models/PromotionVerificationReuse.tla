-------------------- MODULE PromotionVerificationReuse --------------------
CONSTANTS CheckIdentity, CheckPolicy, CheckObservation, CheckFreshness, CheckHook, CheckPass
VARIABLES phase, evidence, current, observed, fresh, hook, decision
vars == <<phase, evidence, current, observed, fresh, hook, decision>>

Identity == {"rollout", "promotion", "camp", "freight", "set"}
Policy == {"strategy", "spec"}
Guards == Identity \union Policy \union {"pass"}

Init ==
    /\ phase = "rollout"
    /\ evidence \in SUBSET Guards
    /\ current = TRUE
    /\ observed = TRUE
    /\ fresh = TRUE
    /\ hook \in BOOLEAN
    /\ decision = "none"

FinishRollout ==
    /\ phase = "rollout"
    /\ phase' = "converged"
    /\ UNCHANGED <<evidence, current, observed, fresh, hook, decision>>

ChangeDeployment ==
    /\ phase = "converged"
    /\ current' \in BOOLEAN
    /\ observed' \in BOOLEAN
    /\ fresh' \in BOOLEAN
    /\ ~fresh => ~fresh'
    /\ UNCHANGED <<phase, evidence, hook, decision>>

AcceptEvidence ==
    /\ ~CheckIdentity \/ Identity \subseteq evidence
    /\ ~CheckPolicy \/ Policy \subseteq evidence
    /\ ~CheckObservation \/ (current /\ observed)
    /\ ~CheckFreshness \/ fresh
    /\ ~CheckHook \/ ~hook
    /\ ~CheckPass \/ "pass" \in evidence

Reuse ==
    /\ phase = "converged"
    /\ AcceptEvidence
    /\ phase' = "done"
    /\ decision' = "reuse"
    /\ UNCHANGED <<evidence, current, observed, fresh, hook>>

StartFresh ==
    /\ phase = "converged"
    /\ ~AcceptEvidence
    /\ phase' = "verifying"
    /\ UNCHANGED <<evidence, current, observed, fresh, hook, decision>>

FinishFresh ==
    /\ phase = "verifying"
    /\ decision' \in {"fresh-pass", "rejected"}
    /\ phase' = "done"
    /\ UNCHANGED <<evidence, current, observed, fresh, hook>>

Next == FinishRollout \/ ChangeDeployment \/ Reuse \/ StartFresh \/ FinishFresh \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars

ReuseRequiresPassingCurrentEvidence ==
    decision = "reuse" => (evidence = Guards /\ current /\ observed /\ fresh /\ ~hook)
EligibleEvidenceAvoidsNewVerification ==
    (evidence = Guards /\ current /\ observed /\ fresh /\ ~hook)
        => phase # "verifying"
=============================================================================
