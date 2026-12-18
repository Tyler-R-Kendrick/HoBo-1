--------------------------- MODULE CalendarSchedule ---------------------------
EXTENDS Naturals, FiniteSets

Inputs ==
    { [kind |-> "date", month |-> m, day |-> d, step |-> 0] :
        m \in 0..13, d \in 0..32 }
    \cup { [kind |-> "day-step", month |-> 1, day |-> 1, step |-> s] :
        s \in 0..32 }
    \cup { [kind |-> "week-step", month |-> 1, day |-> 1, step |-> s] :
        s \in 0..8 }
    \cup { [kind |-> "week-day", month |-> 1, day |-> d, step |-> 0] :
        d \in 0..7 }
    \cup { [kind |-> "week-name", month |-> 1, day |-> d, step |-> 0] :
        d \in 0..7 }
    \cup { [kind |-> k, month |-> 1, day |-> d, step |-> s] :
        k \in {"range-numeric", "range-name", "range-mixed"}, d \in 0..7, s \in 0..7 }
    \cup { [kind |-> "both", month |-> 1, day |-> 1, step |-> 0],
           [kind |-> "wildcard", month |-> 1, day |-> 1, step |-> 0] }

VARIABLES input, result
vars == <<input, result>>

MaxDay(m) == IF m = 2 THEN 29 ELSE IF m \in {4, 6, 9, 11} THEN 30 ELSE 31
Accept ==
    CASE input.kind = "date" -> input.month \in 1..12 /\ input.day \in 1..31 /\ input.day <= MaxDay(input.month)
      [] input.kind = "day-step" -> input.step \in 1..31
      [] input.kind = "week-step" -> input.step \in 1..7
      [] input.kind = "week-day" -> input.day \in 0..6
      [] input.kind = "week-name" -> input.day \in 0..6
      [] input.kind \in {"range-numeric", "range-name"} -> input.day \in 0..6 /\ input.step \in 0..6 /\ input.day <= input.step
      [] input.kind = "range-mixed" -> FALSE
      [] input.kind = "both" -> FALSE
      [] input.kind = "wildcard" -> TRUE

Init == /\ input \in Inputs /\ result = "pending"
Decide == /\ result = "pending"
          /\ result' = IF Accept THEN "accepted" ELSE "denied"
          /\ UNCHANGED input
Spec == Init /\ [][Decide]_vars

TypeOK == /\ input \in Inputs /\ result \in {"pending", "accepted", "denied"}
CalendarDate ==
    input.day \in 1..29 \/
    (input.day = 30 /\ input.month # 2) \/
    (input.day = 31 /\ input.month \in {1, 3, 5, 7, 8, 10, 12})
NoImpossibleDate ==
    result = "accepted" /\ input.kind = "date" /\ input.month \in 1..12 => CalendarDate
NoInvalidMonth == result = "accepted" /\ input.kind = "date" => input.month \in 1..12
BoundedWeekday == result = "accepted" /\ input.kind \in {"week-day", "week-name"} => input.day \in 0..6
BoundedRange == result = "accepted" /\ input.kind \in {"range-numeric", "range-name"} =>
    /\ input.day \in 0..6 /\ input.step \in 0..6 /\ input.day <= input.step
NoMixedRange == result = "accepted" => input.kind # "range-mixed"
BoundedSteps ==
    /\ (result = "accepted" /\ input.kind = "day-step" => input.step \in 1..31)
    /\ (result = "accepted" /\ input.kind = "week-step" => input.step \in 1..7)
NoAmbiguousDays == result = "accepted" => input.kind # "both"
WildcardAccepted == input.kind = "wildcard" => result # "denied"
NoFalseDenial ==
    result = "denied" =>
      /\ (input.kind = "date" => input.month \notin 1..12 \/ ~CalendarDate)
      /\ (input.kind = "day-step" => input.step \notin 1..31)
      /\ (input.kind = "week-step" => input.step \notin 1..7)
      /\ (input.kind = "week-day" => input.day \notin 0..6)
      /\ (input.kind = "week-name" => input.day \notin 0..6)
      /\ (input.kind \in {"range-numeric", "range-name"} =>
          input.day \notin 0..6 \/ input.step \notin 0..6 \/ input.day > input.step)
      /\ input.kind # "wildcard"
WitnessAccepted == result # "accepted"
WitnessDenied == result # "denied"
WitnessRangeAccepted == ~(result = "accepted" /\ input.kind = "range-name")
WitnessRangeDenied == ~(result = "denied" /\ input.kind = "range-numeric")
WitnessMixedDenied == ~(result = "denied" /\ input.kind = "range-mixed")
=============================================================================
