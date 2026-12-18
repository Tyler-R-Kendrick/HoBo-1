------------------------ MODULE AwsSharedTopicBinding ------------------------
VARIABLES path, tableMatch, semanticsMatch, epochsMatch, membersMatch, topicsMatch, bound
vars == <<path, tableMatch, semanticsMatch, epochsMatch, membersMatch, topicsMatch, bound>>
Init == /\ tableMatch \in BOOLEAN /\ semanticsMatch \in BOOLEAN /\ epochsMatch \in BOOLEAN
        /\ membersMatch \in BOOLEAN /\ topicsMatch \in BOOLEAN /\ bound = FALSE
        /\ path \in {"source", "direct"}
Bind == /\ ~bound /\ tableMatch /\ semanticsMatch /\ epochsMatch /\ membersMatch /\ topicsMatch
        /\ bound' = TRUE /\ UNCHANGED <<path, tableMatch, semanticsMatch, epochsMatch, membersMatch, topicsMatch>>
Next == Bind
Spec == Init /\ [][Next]_vars
TypeOK == /\ tableMatch \in BOOLEAN /\ semanticsMatch \in BOOLEAN /\ epochsMatch \in BOOLEAN
          /\ membersMatch \in BOOLEAN /\ topicsMatch \in BOOLEAN /\ bound \in BOOLEAN
          /\ path \in {"source", "direct"}
ExactSharedBus == bound => tableMatch /\ semanticsMatch /\ epochsMatch /\ membersMatch /\ topicsMatch
WitnessBound == ~bound
WitnessSource == ~(bound /\ path = "source")
WitnessDirect == ~(bound /\ path = "direct")
=============================================================================
