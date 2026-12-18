------------------------ MODULE FlagshipTargeting ------------------------
EXTENDS Naturals, FiniteSets
CONSTANT NoRule
Rules == {0, 1}
VARIABLES enabled, defaultValue, priority, matches, values, done, selected, result
vars == <<enabled, defaultValue, priority, matches, values, done, selected, result>>

Eligible == {r \in Rules : matches[r]}
Winner == CHOOSE r \in Eligible : \A other \in Eligible : priority[r] <= priority[other]
Expected == IF ~enabled \/ Eligible = {} THEN NoRule ELSE Winner

Init ==
  /\ enabled \in BOOLEAN
  /\ defaultValue \in BOOLEAN
  /\ priority \in [Rules -> Rules]
  /\ priority[0] # priority[1]
  /\ matches \in [Rules -> BOOLEAN]
  /\ values \in [Rules -> BOOLEAN]
  /\ done = FALSE
  /\ selected = NoRule
  /\ result = defaultValue

Evaluate ==
  /\ ~done
  /\ selected' = IF ~enabled \/ Eligible = {} THEN NoRule ELSE Winner
  /\ result' = IF selected' = NoRule THEN defaultValue ELSE values[selected']
  /\ done' = TRUE
  /\ UNCHANGED <<enabled, defaultValue, priority, matches, values>>

Next == Evaluate \/ (done /\ UNCHANGED vars)
Spec == Init /\ [][Next]_vars
CorrectSelection == done => selected = Expected
CorrectValue == done => result = IF Expected = NoRule THEN defaultValue ELSE values[Expected]
FirstRuleWitness == ~(done /\ enabled /\ matches[0] /\ matches[1] /\ selected = 0)
SecondRuleWitness == ~(done /\ enabled /\ matches[0] /\ matches[1] /\ selected = 1)
DefaultWitness == ~(done /\ enabled /\ Eligible = {} /\ selected = NoRule)
DisabledWitness == ~(done /\ ~enabled /\ Eligible # {} /\ selected = NoRule)
=============================================================================
