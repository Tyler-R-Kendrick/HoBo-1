------------------------- MODULE MessagingScopeStartup -------------------------
EXTENDS Naturals
CONSTANTS A, B
Hosts == {A, B}
VARIABLES revoked, stage, badBegin, badInvoke, badComplete, metadataRead, badMetadata, independentMetadata, independentBegin, pendingMetadata, deniedMetadata
vars == <<revoked, stage, badBegin, badInvoke, badComplete, metadataRead, badMetadata, independentMetadata, independentBegin, pendingMetadata, deniedMetadata>>
Init == /\ revoked = {} /\ stage = [h \in Hosts |-> "idle"]
        /\ badBegin = FALSE /\ badInvoke = FALSE /\ badComplete = FALSE
        /\ metadataRead = {} /\ badMetadata = FALSE /\ independentMetadata = FALSE /\ independentBegin = FALSE /\ pendingMetadata = {} /\ deniedMetadata = {}
Begin(h) == /\ stage[h] = "idle" /\ h \notin revoked
            /\ stage' = [stage EXCEPT ![h] = "pending"]
            /\ badBegin' = (badBegin \/ h \in revoked)
            /\ independentBegin' = (independentBegin \/ (h = B /\ A \in revoked))
            /\ UNCHANGED <<revoked, badInvoke, badComplete, metadataRead, badMetadata, independentMetadata, pendingMetadata, deniedMetadata>>
Invoke(h) == /\ stage[h] = "pending" /\ h \notin revoked
             /\ stage' = [stage EXCEPT ![h] = "running"]
             /\ badInvoke' = (badInvoke \/ h \in revoked)
             /\ UNCHANGED <<revoked, badBegin, badComplete, metadataRead, badMetadata, independentMetadata, independentBegin, pendingMetadata, deniedMetadata>>
Complete(h) == /\ stage[h] = "running" /\ h \notin revoked
               /\ stage' = [stage EXCEPT ![h] = "started"]
               /\ badComplete' = (badComplete \/ h \in revoked)
               /\ UNCHANGED <<revoked, badBegin, badInvoke, metadataRead, badMetadata, independentMetadata, independentBegin, pendingMetadata, deniedMetadata>>
RejectStart(h) == /\ stage[h] \in {"idle", "pending", "running"} /\ h \in revoked
                  /\ stage' = [stage EXCEPT ![h] = "unknown"]
                  /\ UNCHANGED <<revoked, badBegin, badInvoke, badComplete, metadataRead, badMetadata, independentMetadata, independentBegin, pendingMetadata, deniedMetadata>>
Revoke(h) == /\ h \notin revoked /\ revoked' = revoked \cup {h}
             /\ UNCHANGED <<stage, badBegin, badInvoke, badComplete, metadataRead, badMetadata, independentMetadata, independentBegin, pendingMetadata, deniedMetadata>>
BeginMetadata(h) == /\ h \notin revoked /\ h \notin pendingMetadata
                    /\ pendingMetadata' = pendingMetadata \cup {h}
                    /\ UNCHANGED <<revoked, stage, badBegin, badInvoke, badComplete, metadataRead, badMetadata, independentMetadata, independentBegin, deniedMetadata>>
ReadMetadata(h) == /\ h \notin revoked /\ h \in pendingMetadata
                   /\ pendingMetadata' = pendingMetadata \ {h}
                   /\ metadataRead' = metadataRead \cup {h}
                   /\ badMetadata' = (badMetadata \/ h \in revoked)
                   /\ independentMetadata' = (independentMetadata \/ (h = B /\ A \in revoked))
                   /\ UNCHANGED <<revoked, stage, badBegin, badInvoke, badComplete, independentBegin, deniedMetadata>>
DenyMetadata(h) == /\ h \in revoked /\ h \in pendingMetadata
                   /\ pendingMetadata' = pendingMetadata \ {h}
                   /\ deniedMetadata' = deniedMetadata \cup {h}
                   /\ UNCHANGED <<revoked, stage, badBegin, badInvoke, badComplete, metadataRead, badMetadata, independentMetadata, independentBegin>>
Next == \E h \in Hosts: Begin(h) \/ Invoke(h) \/ Complete(h) \/ RejectStart(h) \/ Revoke(h) \/ BeginMetadata(h) \/ ReadMetadata(h) \/ DenyMetadata(h)
Spec == Init /\ [][Next]_vars
TypeOK == /\ revoked \subseteq Hosts /\ stage \in [Hosts -> {"idle", "pending", "running", "started", "unknown"}]
          /\ badBegin \in BOOLEAN /\ badInvoke \in BOOLEAN /\ badComplete \in BOOLEAN
          /\ metadataRead \subseteq Hosts /\ badMetadata \in BOOLEAN /\ independentMetadata \in BOOLEAN /\ independentBegin \in BOOLEAN
          /\ pendingMetadata \subseteq Hosts /\ deniedMetadata \subseteq Hosts
NoRevokedBegin == ~badBegin
NoRevokedInvoke == ~badInvoke
NoRevokedComplete == ~badComplete
NoRevokedMetadata == ~badMetadata
WitnessIndependentStart == ~(independentBegin /\ stage[B] = "started")
WitnessIndependentMetadata == ~independentMetadata
WitnessDeniedMetadata == A \notin deniedMetadata
WitnessRejectedStart == stage[A] # "unknown"
=============================================================================
