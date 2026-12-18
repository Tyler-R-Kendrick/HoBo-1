------------------------- MODULE AwsCalendarSchedule -------------------------
EXTENDS Naturals, FiniteSets

Inputs ==
  { [kind |-> "date", month |-> m, day |-> d, last |-> 0] : m \in 0..13, d \in 0..32 }
  \cup { [kind |-> "weekday", month |-> 1, day |-> d, last |-> 0] : d \in 0..7 }
  \cup { [kind |-> "range", month |-> 1, day |-> d, last |-> l] : d \in 0..7, l \in 0..7 }
  \cup { [kind |-> "step", month |-> 1, day |-> d, last |-> 0] : d \in 0..8 }
  \cup { [kind |-> "day-step", month |-> 1, day |-> d, last |-> 0] : d \in 0..32 }
  \cup { [kind |-> "both", month |-> 1, day |-> 1, last |-> 0] }

VARIABLES input, result, emitted
vars == <<input, result, emitted>>
MaxDay(m) == IF m = 2 THEN 29 ELSE IF m \in {4, 6, 9, 11} THEN 30 ELSE 31
Valid == CASE input.kind = "date" -> input.month \in 1..12 /\ input.day \in 1..31 /\ input.day <= MaxDay(input.month)
           [] input.kind = "weekday" -> input.day \in 0..6
           [] input.kind = "range" -> input.day \in 0..6 /\ input.last \in input.day..6
           [] input.kind = "step" -> input.day \in 1..7
           [] input.kind = "day-step" -> input.day \in 1..31
           [] OTHER -> FALSE
Selected == CASE input.kind = "weekday" -> {input.day}
              [] input.kind = "range" -> input.day..input.last
              [] input.kind = "step" -> { d \in 0..6 : d % input.day = 0 }
              [] OTHER -> {}
Canonical(d) == <<"SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT">>[d + 1]
Emit(d) == <<"SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT">>[d + 1]
Init == /\ input \in Inputs /\ result = "pending" /\ emitted = {}
Decide == /\ result = "pending"
          /\ result' = IF Valid THEN "accepted" ELSE "denied"
          /\ emitted' = IF Valid THEN {Emit(d) : d \in Selected} ELSE {}
          /\ UNCHANGED input
Spec == Init /\ [][Decide]_vars
TypeOK == /\ input \in Inputs /\ result \in {"pending", "accepted", "denied"}
          /\ emitted \subseteq {"SUN", "MON", "TUE", "WED", "THU", "FRI", "SAT"}
CorrectWeekdays == result = "accepted" => emitted = {Canonical(d) : d \in Selected}
NoImpossibleDate == result = "accepted" /\ input.kind = "date" =>
  /\ input.month \in 1..12 /\ input.day \in 1..31
  /\ (input.day <= 29 \/ (input.day = 30 /\ input.month # 2) \/
      (input.day = 31 /\ input.month \in {1, 3, 5, 7, 8, 10, 12}))
BoundedSteps == /\ (result = "accepted" /\ input.kind = "step" => input.day \in 1..7)
                /\ (result = "accepted" /\ input.kind = "day-step" => input.day \in 1..31)
NoAmbiguousDays == result = "accepted" => input.kind # "both"
NoFalseDenial == result = "denied" =>
  /\ (input.kind = "date" => input.month \notin 1..12 \/ input.day \notin 1..31 \/
      (input.month = 2 /\ input.day > 29) \/
      (input.month \in {4, 6, 9, 11} /\ input.day = 31))
  /\ (input.kind = "weekday" => input.day \notin 0..6)
  /\ (input.kind = "range" => input.day \notin 0..6 \/ input.last \notin input.day..6)
  /\ (input.kind = "step" => input.day \notin 1..7)
  /\ (input.kind = "day-step" => input.day \notin 1..31)
WitnessAccepted == result # "accepted"
WitnessDenied == result # "denied"
=============================================================================
