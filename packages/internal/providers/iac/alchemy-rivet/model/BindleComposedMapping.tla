------------------------- MODULE BindleComposedMapping -------------------------
EXTENDS Naturals, FiniteSets
Resources == {"topic", "queue", "data", "kv", "bucket", "job", "schedule"}
VARIABLES declared, captured, registryMatches, graphMatches, mapped, physical, bound, claim, mode
vars == <<declared, captured, registryMatches, graphMatches, mapped, physical, bound, claim, mode>>
Init == /\ declared \in SUBSET Resources /\ declared # {} /\ Cardinality(declared) <= 4
        /\ captured \in SUBSET Resources /\ Cardinality(captured) <= 4 /\ registryMatches \in BOOLEAN
        /\ graphMatches \in BOOLEAN /\ mode \in {"topicless", "bus"}
        /\ mapped = FALSE /\ physical = 0 /\ bound = {} /\ claim = {}
Map == /\ ~mapped /\ declared = captured /\ registryMatches /\ graphMatches
       /\ (mode # "topicless" \/ "topic" \notin captured)
       /\ mapped' = TRUE /\ physical' = 1 /\ bound' = {"application"} \cup captured
       /\ claim' = captured
       /\ UNCHANGED <<declared, captured, registryMatches, graphMatches, mode>>
Next == Map
Spec == Init /\ [][Next]_vars
TypeOK == /\ declared \subseteq Resources /\ captured \subseteq Resources
          /\ registryMatches \in BOOLEAN /\ graphMatches \in BOOLEAN /\ mode \in {"topicless", "bus"} /\ mapped \in BOOLEAN
          /\ physical \in 0..1 /\ bound \subseteq Resources \cup {"application"} /\ claim \subseteq Resources
GrantAgreement == mapped => declared = captured
RegistryAgreement == mapped => registryMatches
GraphAgreement == mapped => graphMatches
OnePhysicalResource == mapped => physical = 1
CompleteBindings == mapped => bound = {"application"} \cup declared
ClaimAgreement == mapped => claim = captured
TopiclessExcludesTopics == mapped /\ mode = "topicless" => "topic" \notin bound
WitnessTopicless == ~(mapped /\ mode = "topicless" /\ {"queue", "data"} \subseteq bound)
WitnessTopiclessKv == ~(mapped /\ mode = "topicless" /\ {"queue", "kv"} \subseteq bound)
WitnessData == ~(mapped /\ "data" \in bound)
WitnessWithoutTopic == ~(mapped /\ "topic" \notin bound)
WitnessWithoutQueue == ~(mapped /\ "queue" \notin bound)
WitnessWithoutData == ~(mapped /\ "data" \notin bound)
WitnessKv == ~(mapped /\ "kv" \in bound)
WitnessWithoutKv == ~(mapped /\ "kv" \notin bound)
WitnessSchedule == ~(mapped /\ "schedule" \in bound)
WitnessAllFour == ~(mapped /\ {"topic", "queue", "job", "schedule"} \subseteq bound)
WitnessJob == ~(mapped /\ "job" \in bound)
WitnessWithoutJob == ~(mapped /\ "job" \notin bound)
WitnessBucket == ~(mapped /\ "bucket" \in bound)
WitnessWithoutBucket == ~(mapped /\ "bucket" \notin bound)
=============================================================================
