------------------------- MODULE ResourceOperation --------------------------
EXTENDS Naturals, FiniteSets
CONSTANT CompareSequence, VerifyExecutor, StrictVerdict
Clients == {"cli", "mcp", "viewer"}
VARIABLES verdict, grant, op, fresh, version, readAt, claims, approvedWhileAuthorized, authorizedAtClaim
vars == <<verdict, grant, op, fresh, version, readAt, claims, approvedWhileAuthorized, authorizedAtClaim>>

Init ==
  /\ verdict = "pending"
  /\ grant = "invited"
  /\ op = "open"
  /\ fresh = TRUE
  /\ version = 1
  /\ readAt = [c \in Clients |-> 0]
  /\ claims = {}
  /\ authorizedAtClaim = TRUE
  /\ approvedWhileAuthorized = TRUE

GrantChange ==
  /\ grant # "reissued"
  /\ grant' = CASE grant = "invited" -> "accepted"
                [] grant = "accepted" -> "revoked"
                [] grant = "revoked" -> "reissued"
  /\ version' = version + 1
  /\ UNCHANGED <<verdict, op, fresh, readAt, claims, approvedWhileAuthorized, authorizedAtClaim>>

OwnerDecision ==
  /\ op \in {"open", "approved"}
  /\ \/ op = "approved"
     \/ ~VerifyExecutor
     \/ (grant = "accepted" /\ fresh)
  /\ approvedWhileAuthorized' =
      (approvedWhileAuthorized /\ (op = "approved" \/ (grant = "accepted" /\ fresh)))
  /\ op' = IF op = "open" THEN "approved" ELSE "cancelled"
  /\ version' = version + 1
  /\ UNCHANGED <<verdict, grant, fresh, readAt, claims, authorizedAtClaim>>

Invalidate ==
  /\ fresh
  /\ fresh' = FALSE
  /\ UNCHANGED <<verdict, grant, op, version, readAt, claims, approvedWhileAuthorized, authorizedAtClaim>>

Read(c) ==
  /\ op = "approved"
  /\ grant = "accepted"
  /\ readAt[c] = 0
  /\ readAt' = [readAt EXCEPT ![c] = version]
  /\ UNCHANGED <<verdict, grant, op, fresh, version, claims, approvedWhileAuthorized, authorizedAtClaim>>

Claim(c) ==
  /\ c # "viewer"
  /\ c \notin claims
  /\ readAt[c] # 0
  /\ fresh
  /\ (~CompareSequence \/ version = readAt[c])
  /\ claims' = claims \cup {c}
  /\ authorizedAtClaim' = (authorizedAtClaim /\ grant = "accepted" /\ op = "approved" /\ fresh)
  /\ op' = "started"
  /\ version' = version + 1
  /\ UNCHANGED <<verdict, grant, fresh, readAt, approvedWhileAuthorized>>

Check ==
  /\ op = "started"
  /\ verdict' \in {"yes", "no", "malformed"}
  /\ op' = IF verdict' = "yes" \/ (~StrictVerdict /\ verdict' = "malformed")
             THEN "recovered" ELSE "failed"
  /\ version' = version + 1
  /\ UNCHANGED <<grant, readAt, fresh, claims, approvedWhileAuthorized, authorizedAtClaim>>

Next == GrantChange \/ OwnerDecision \/ Invalidate \/ Check
        \/ (\E c \in Clients : Read(c) \/ Claim(c))
Spec == Init /\ [][Next]_vars
OneClaim == Cardinality(claims) <= 1
NoDelegation == "viewer" \notin claims
CurrentApproval == authorizedAtClaim
LiveExecutor == approvedWhileAuthorized
ConsistentOutcome == (claims # {}) <=> (op \in {"started", "failed", "recovered"})
ExactOutcome ==
  /\ ((op = "recovered") <=> (verdict = "yes"))
  /\ ((op = "failed") <=> (verdict \in {"no", "malformed"}))
NoMalformed == verdict # "malformed"
NoRecovery == op # "recovered"
=============================================================================
