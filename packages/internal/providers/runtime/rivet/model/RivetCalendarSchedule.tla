----------------------- MODULE RivetCalendarSchedule -----------------------
EXTENDS Naturals

\* Month 0 represents a wildcard.  The bounded input set also includes
\* invalid boundary values and the ambiguous case where both day fields are set.
Inputs ==
  { [kind |-> "date", month |-> m, day |-> d] : m \in 0..13, d \in 0..32 }
  \cup { [kind |-> "weekday", month |-> 0, day |-> d] : d \in 0..7 }
  \cup { [kind |-> "both", month |-> 0, day |-> 1] }

VARIABLES input, result
vars == <<input, result>>
LastDay(m) == IF m = 2 THEN 29 ELSE IF m \in {4, 6, 9, 11} THEN 30 ELSE 31
Admit == CASE input.kind = "date" ->
                 input.day \in 1..31 /\ (input.month = 0 \/
                   (input.month \in 1..12 /\ input.day <= LastDay(input.month)))
          [] input.kind = "weekday" -> input.day \in 0..6
          [] OTHER -> FALSE
Legal == CASE input.kind = "date" ->
                 input.day \in 1..31 /\ (input.month = 0 \/
                   (input.month \in 1..12 /\
                     (input.day <= 29 \/ (input.day = 30 /\ input.month # 2) \/
                       (input.day = 31 /\ input.month \in {1, 3, 5, 7, 8, 10, 12}))))
          [] input.kind = "weekday" -> input.day \in 0..6
          [] OTHER -> FALSE
Init == /\ input \in Inputs /\ result = "pending"
Decide == /\ result = "pending"
          /\ result' = IF Admit THEN "accepted" ELSE "denied"
          /\ UNCHANGED input
Spec == Init /\ [][Decide]_vars
TypeOK == /\ input \in Inputs /\ result \in {"pending", "accepted", "denied"}
NoInvalidAdmission == result = "accepted" => Legal
NoFalseDenial == result = "denied" => ~Legal
WitnessAccepted == result # "accepted"
WitnessDenied == result # "denied"
=============================================================================
