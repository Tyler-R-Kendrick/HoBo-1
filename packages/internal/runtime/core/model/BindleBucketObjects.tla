-------------------------- MODULE BindleBucketObjects --------------------------
EXTENDS FiniteSets
Buckets == {"images", "archive"}
Names == {"one", "two"}
Verbs == {"read", "write", "delete"}
Slots == Buckets \X Names
Slot(b, n) == <<b, n>>
VARIABLES grant, data, disclosed
vars == <<grant, data, disclosed>>
Init == /\ grant \in [Buckets -> SUBSET Verbs]
        /\ data = [slot \in Slots |-> "empty"] /\ disclosed = "none"
Write(b,n) == /\ "write" \in grant[b]
              /\ data' = [data EXCEPT ![Slot(b,n)] = b]
              /\ UNCHANGED <<grant, disclosed>>
Delete(b,n) == /\ "delete" \in grant[b]
               /\ data' = [data EXCEPT ![Slot(b,n)] = "empty"]
               /\ UNCHANGED <<grant, disclosed>>
Read(b,n) == /\ "read" \in grant[b] /\ data[Slot(b,n)] # "empty"
             /\ disclosed' = data[Slot(b,n)]
             /\ UNCHANGED <<grant, data>>
Next == \E b \in Buckets, n \in Names: Write(b,n) \/ Delete(b,n) \/ Read(b,n)
Spec == Init /\ [][Next]_vars
TypeOK == /\ grant \in [Buckets -> SUBSET Verbs]
          /\ data \in [Slots -> Buckets \cup {"empty"}]
          /\ disclosed \in Buckets \cup {"none"}
BucketIsolation == \A b \in Buckets, n \in Names: data[<<b,n>>] \in {"empty",b}
WitnessRead == disclosed = "none"
=============================================================================
