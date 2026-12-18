---------------------- MODULE RecoveryLease ----------------------
EXTENDS Naturals, FiniteSets

Owners == {"left", "right"}
VARIABLES holders, active, staged, valid, visible, copies, migrated, writes

vars == <<holders, active, staged, valid, visible, copies, migrated, writes>>
data == <<staged, valid, visible, copies>>
steps == <<migrated, writes>>

Init ==
    /\ holders = {}
    /\ active = {}
    /\ staged = FALSE
    /\ valid = FALSE
    /\ visible = FALSE
    /\ copies = {"old"}
    /\ migrated = FALSE
    /\ writes = 0

Acquire ==
    /\ holders = {}
    /\ \E i \in Owners :
        /\ holders' = {i}
        /\ active' = active \cup {i}
    /\ staged' = FALSE
    /\ valid' = FALSE
    /\ UNCHANGED <<visible, copies, steps>>

Exit ==
    /\ holders # {}
    /\ holders' = {}
    /\ active' = active \ holders
    /\ UNCHANGED <<data, steps>>

Capture ==
    /\ holders # {}
    /\ ~staged /\ ~visible
    /\ staged' = TRUE
    /\ UNCHANGED <<holders, active, valid, visible, copies, steps>>

Verify ==
    /\ holders # {}
    /\ staged /\ ~valid
    /\ valid' = TRUE
    /\ UNCHANGED <<holders, active, staged, visible, copies, steps>>

Publish ==
    /\ holders # {}
    /\ staged /\ valid
    /\ visible' = valid
    /\ copies' = copies \cup {"new"}
    /\ staged' = FALSE
    /\ valid' = FALSE
    /\ UNCHANGED <<holders, active, steps>>

Retain ==
    /\ holders # {}
    /\ visible
    /\ copies' = copies \ {"old"}
    /\ UNCHANGED <<holders, active, staged, valid, visible, steps>>

Start ==
    /\ holders # {}
    /\ ~migrated
    /\ migrated' = TRUE
    /\ writes' = writes + 1
    /\ UNCHANGED <<holders, active, data>>

Next == Acquire \/ Exit \/ Capture \/ Verify \/ Publish \/ Retain \/ Start \/ UNCHANGED vars
Spec == Init /\ [][Next]_vars
SingleLease == active = holders /\ Cardinality(active) <= 1
NoDuplicate == writes \in 0..1 /\ migrated = (writes = 1)
Preserved == /\ copies # {}
             /\ ("new" \in copies) = visible
             /\ (~visible => "old" \in copies)
             /\ (valid => staged)
             /\ (staged => ~visible)

=================================================================
