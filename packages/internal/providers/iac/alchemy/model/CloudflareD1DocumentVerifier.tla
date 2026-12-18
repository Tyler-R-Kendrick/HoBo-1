--------------------- MODULE CloudflareD1DocumentVerifier ---------------------
EXTENDS Naturals

VARIABLES calls, unexpectedCalls, quarantined
vars == <<calls, unexpectedCalls, quarantined>>

Init == /\ calls = 0 /\ unexpectedCalls = 0 /\ quarantined = FALSE

Invoke(result) ==
  /\ ~quarantined /\ calls < 2
  /\ result \in {"boolean", "unexpected"}
  /\ calls' = calls + 1
  /\ unexpectedCalls' = unexpectedCalls + IF result = "unexpected" THEN 1 ELSE 0
  /\ quarantined' = (result = "unexpected")

Next == \E result \in {"boolean", "unexpected"}: Invoke(result)
Spec == Init /\ [][Next]_vars
TypeOK == /\ calls \in 0..2 /\ unexpectedCalls \in 0..2 /\ quarantined \in BOOLEAN
NoRepeatedUnexpected == unexpectedCalls <= 1
NoQuarantine == ~quarantined
=============================================================================
