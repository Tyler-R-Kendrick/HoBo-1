--------------------- MODULE AwsTopicComponentRouting ---------------------
Topics == {"orders", "dead"}
Inputs == Topics \cup {"other"}
Tables == {"orders-table", "dead-table"}
TableOf(topic) == IF topic = "orders" THEN "orders-table" ELSE IF topic = "dead" THEN "dead-table" ELSE "none"
VARIABLES input, captured, routed, orderGrant, deadGrant, membersCurrent, active, phase,
          effect, disclosed, unknown, dispatchProof, disclosureProof, routedTable, writtenTable
vars == <<input, captured, routed, orderGrant, deadGrant, membersCurrent, active, phase,
          effect, disclosed, unknown, dispatchProof, disclosureProof, routedTable, writtenTable>>
Init == /\ input \in Inputs /\ captured = "none" /\ routed = "none"
        /\ orderGrant \in BOOLEAN /\ deadGrant \in BOOLEAN /\ membersCurrent = TRUE /\ active = TRUE
        /\ phase = "idle" /\ effect = "none" /\ disclosed = FALSE
        /\ unknown = FALSE /\ dispatchProof = FALSE /\ disclosureProof = FALSE
        /\ routedTable = "none" /\ writtenTable = "none"
Allowed == (captured = "orders" /\ orderGrant) \/ (captured = "dead" /\ deadGrant)
Capture == /\ phase = "idle" /\ captured' = input /\ phase' = "captured"
           /\ UNCHANGED <<input, routed, orderGrant, deadGrant, membersCurrent, active, effect, disclosed, unknown, dispatchProof, disclosureProof, routedTable, writtenTable>>
Edit == /\ input' \in Inputs
        /\ UNCHANGED <<captured, routed, orderGrant, deadGrant, membersCurrent, active, phase, effect, disclosed, unknown, dispatchProof, disclosureProof, routedTable, writtenTable>>
Route == /\ phase = "captured" /\ routed' = IF captured \in Topics THEN captured ELSE "none"
         /\ routedTable' = TableOf(captured) /\ phase' = "routed"
         /\ UNCHANGED <<input, captured, orderGrant, deadGrant, membersCurrent, active, effect, disclosed, unknown, dispatchProof, disclosureProof, writtenTable>>
WithdrawOrders == /\ orderGrant /\ orderGrant' = FALSE
                  /\ UNCHANGED <<input, captured, routed, deadGrant, membersCurrent, active, phase, effect, disclosed, unknown, dispatchProof, disclosureProof, routedTable, writtenTable>>
WithdrawDead == /\ deadGrant /\ deadGrant' = FALSE
                /\ UNCHANGED <<input, captured, routed, orderGrant, membersCurrent, active, phase, effect, disclosed, unknown, dispatchProof, disclosureProof, routedTable, writtenTable>>
Invalidate == /\ membersCurrent /\ membersCurrent' = FALSE
              /\ UNCHANGED <<input, captured, routed, orderGrant, deadGrant, active, phase, effect, disclosed, unknown, dispatchProof, disclosureProof, routedTable, writtenTable>>
Close == /\ active /\ active' = FALSE
         /\ UNCHANGED <<input, captured, routed, orderGrant, deadGrant, membersCurrent, phase, effect, disclosed, unknown, dispatchProof, disclosureProof, routedTable, writtenTable>>
Dispatch == /\ phase = "routed" /\ active /\ membersCurrent /\ Allowed /\ routed = captured
            /\ effect' = routed /\ writtenTable' = routedTable /\ phase' = "pending"
            /\ dispatchProof' = (active /\ membersCurrent /\ Allowed /\ routed = captured /\ captured \in Topics)
            /\ UNCHANGED <<input, captured, routed, orderGrant, deadGrant, membersCurrent, active, disclosed, unknown, disclosureProof, routedTable>>
Disclose == /\ phase = "pending" /\ active /\ membersCurrent /\ Allowed
            /\ disclosed' = TRUE /\ phase' = "done"
            /\ disclosureProof' = (active /\ membersCurrent /\ Allowed /\ effect = captured)
            /\ UNCHANGED <<input, captured, routed, orderGrant, deadGrant, membersCurrent, active, effect, unknown, dispatchProof, routedTable, writtenTable>>
Unknown == /\ phase \in {"routed", "pending"} /\ phase' = "done" /\ unknown' = TRUE
           /\ UNCHANGED <<input, captured, routed, orderGrant, deadGrant, membersCurrent, active, effect, disclosed, dispatchProof, disclosureProof, routedTable, writtenTable>>
Next == Capture \/ Edit \/ Route \/ WithdrawOrders \/ WithdrawDead \/ Invalidate \/ Close \/ Dispatch \/ Disclose \/ Unknown
Spec == Init /\ [][Next]_vars
TypeOK == /\ input \in Inputs /\ captured \in Inputs \cup {"none"} /\ routed \in Topics \cup {"none"}
          /\ orderGrant \in BOOLEAN /\ deadGrant \in BOOLEAN /\ membersCurrent \in BOOLEAN /\ active \in BOOLEAN
          /\ phase \in {"idle", "captured", "routed", "pending", "done"}
          /\ effect \in Topics \cup {"none"}
          /\ disclosed \in BOOLEAN /\ unknown \in BOOLEAN
          /\ dispatchProof \in BOOLEAN /\ disclosureProof \in BOOLEAN
          /\ routedTable \in Tables \cup {"none"} /\ writtenTable \in Tables \cup {"none"}
AuthorizedRoute == effect # "none" => dispatchProof /\ effect = captured
PhysicalRoute == writtenTable # "none" => writtenTable = TableOf(captured)
AuthorizedDisclosure == disclosed => disclosureProof /\ effect = captured
NoAmbiguousResult == ~(disclosed /\ unknown)
WitnessOrdersTable == ~(writtenTable = "orders-table")
WitnessDeadTable == ~(writtenTable = "dead-table")
WitnessOrders == ~(effect = "orders")
WitnessDead == ~(effect = "dead")
WitnessUnknown == ~unknown
WitnessOtherUnknown == ~(captured = "other" /\ phase = "done" /\ unknown /\ effect = "none")
WitnessEdit == ~(phase = "pending" /\ input # captured)
WitnessWithdraw == ~(phase = "pending" /\ ~Allowed)
WitnessInvalidation == ~(phase = "pending" /\ ~membersCurrent)
=============================================================================
