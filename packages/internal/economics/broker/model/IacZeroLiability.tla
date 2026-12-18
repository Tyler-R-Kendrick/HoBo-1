-------------------------- MODULE IacZeroLiability ---------------------------
EXTENDS Naturals, FiniteSets

\* A bounded hold remains active even when its certified maximum is zero.
\* Admission and release are atomic; pricing certification and settlement
\* are inputs outside this small mutual-exclusion model.
Ops == {"one", "two"}
Limit == 1
VARIABLES status, liability
vars == <<status, liability>>

Init ==
  /\ status = [o \in Ops |-> "idle"]
  /\ liability = [o \in Ops |-> 0]

Bounded == {o \in Ops : status[o] = "bounded"}
Unbounded == {o \in Ops : status[o] = "unbounded"}
HeldLiability == liability["one"] + liability["two"]

ReserveBounded(o, amount) ==
  /\ status[o] = "idle" /\ Unbounded = {}
  /\ amount \in 0..1 /\ HeldLiability + amount <= Limit
  /\ status' = [status EXCEPT ![o] = "bounded"]
  /\ liability' = [liability EXCEPT ![o] = amount]

ReserveUnbounded(o) ==
  /\ status[o] = "idle" /\ Bounded = {}
  /\ status' = [status EXCEPT ![o] = "unbounded"]
  /\ UNCHANGED liability

Release(o) ==
  /\ status[o] # "idle"
  /\ status' = [status EXCEPT ![o] = "idle"]
  /\ liability' = [liability EXCEPT ![o] = 0]

Next == \E o \in Ops :
  \/ (\E amount \in 0..1 : ReserveBounded(o, amount))
  \/ ReserveUnbounded(o) \/ Release(o)
Spec == Init /\ [][Next]_vars

TypeOK ==
  /\ status \in [Ops -> {"idle", "bounded", "unbounded"}]
  /\ liability \in [Ops -> 0..1]
  /\ \A o \in Ops : status[o] # "bounded" => liability[o] = 0
ExclusiveExposure == Bounded = {} \/ Unbounded = {}
WithinLimit == HeldLiability <= Limit
NoZeroHold == \A o \in Bounded : liability[o] # 0
NoTwoUnbounded == Cardinality(Unbounded) < 2
=============================================================================
