------------------------------ MODULE OwnerRecovery ------------------------------
EXTENDS Naturals
CONSTANT Limit
VARIABLES phase, host, approved, attempts, result
vars == <<phase, host, approved, attempts, result>>
Outcomes == {"ready", "busy", "absent", "wrongScope", "rotated", "corrupt",
             "deleted", "expired", "revoked", "denied", "cancelled"}
Phases == {"probe", "review", "restore", "connected", "stopped", "prompt", "done"}
Init == /\ phase = "probe" /\ host = 1 /\ approved = 0
        /\ attempts = 0 /\ result = "absent"
Read ==
    /\ phase \in {"probe", "restore"}
    /\ result' \in Outcomes
    /\ attempts' = attempts + 1
    /\ phase' = IF result' = "ready"
                THEN IF phase = "probe" THEN "review" ELSE "connected"
                ELSE IF result' = "busy" /\ attempts < Limit - 1
                     THEN phase ELSE "stopped"
    /\ UNCHANGED <<host, approved>>
Review == /\ phase = "review"
          /\ phase' \in {"restore", "stopped"}
          /\ approved' = IF phase' = "restore" THEN host ELSE 0
          /\ attempts' = 0
          /\ UNCHANGED <<host, result>>
Restart == /\ phase = "connected" /\ host = 1
           /\ host' = host + 1 /\ phase' = "probe" /\ approved' = 0
           /\ attempts' = 0 /\ result' = "absent"
Finish == /\ phase = "connected" /\ phase' = "done"
          /\ UNCHANGED <<host, approved, attempts, result>>
Terminal == phase \in {"stopped", "done", "prompt"}
Progress == Read \/ Review \/ Restart \/ Finish
Next == Progress \/ (Terminal /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars /\ WF_vars(Progress)
TypeOK == /\ phase \in Phases /\ host \in 1..2 /\ approved \in 0..2
          /\ attempts \in 0..Limit /\ result \in Outcomes
ReuseOnly == phase # "prompt"
FreshConsent == /\ (phase \in {"probe", "review"} => approved = 0)
                /\ (phase \in {"restore", "connected", "done"} => approved = host)
OnlyVerified == phase \in {"review", "connected", "done"} => result = "ready"
OnlyTransient == phase \in {"probe", "restore"} /\ attempts > 0 => result = "busy"
BoundedReads == phase \in {"probe", "restore"} => attempts < Limit
Settles == <> Terminal
NoRestartSuccess == ~(host = 2 /\ phase = "done" /\ attempts = Limit)
NoExhaustion == ~(phase = "stopped" /\ result = "busy" /\ attempts = Limit)
NoLateRevocation == ~(phase = "stopped" /\ approved = host /\ result = "revoked")
=============================================================================
