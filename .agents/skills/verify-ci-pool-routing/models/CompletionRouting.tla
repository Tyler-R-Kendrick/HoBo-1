------------------------- MODULE CompletionRouting -------------------------
(***************************************************************************)
(* Completion-time-aware selection (scripts/ci/pool-routing.mts           *)
(* chooseByCompletion).                                                    *)
(*                                                                         *)
(* A job may run on the pools in its eligible set. Each pool has a price  *)
(* class (free self-hosted, or prepaid/included minutes), a health, free  *)
(* slots, and an estimate made of start latency (queue depth, pickup      *)
(* latency, cold start) and run duration (that job's history on that      *)
(* pool), with whether that data is fresh. Selection: among healthy pools *)
(* in the job's set with a free slot, keep the cheapest class that has    *)
(* any; within it prefer pools with fresh estimates (a pool with stale     *)
(* data counts as unproven and is used only when no fresh pool can take   *)
(* the job); among those pick the least estimated completion; ties share  *)
(* by free slots, in any pool order. Never a dearer class to save time.   *)
(***************************************************************************)
EXTENDS Integers, FiniteSets, Sequences

CONSTANTS A, B, C, Mutation

Pools == {A, B, C}
Order == <<A, B, C>>
Reversed == <<C, B, A>>
Class == [p \in Pools |-> IF p = C THEN "prepaid" ELSE "free"]
Rank == [c \in {"free", "prepaid"} |-> IF c = "free" THEN 0 ELSE 1]
Mutations == {"none", "ignore-run", "ignore-wait", "cross-class", "stale-as-fresh", "priority"}
ASSUME Mutation \in Mutations

VARIABLES health, fresh, start, run, free, elig
vars == <<health, fresh, start, run, free, elig>>

Eligibles == {Pools, {A}, {B, C}}

SpecAdmitted(p) == p \in elig /\ health[p] = "healthy" /\ free[p] > 0
SpecClass == IF \E p \in Pools : SpecAdmitted(p) /\ Class[p] = "free" THEN "free" ELSE "prepaid"
SpecInClass == {p \in Pools : SpecAdmitted(p) /\ Class[p] = SpecClass}
SpecFresh == {p \in SpecInClass : fresh[p]}
SpecCand == IF SpecFresh # {} THEN SpecFresh ELSE SpecInClass
SpecEst(p) == start[p] + run[p]
SpecBest == {p \in SpecCand : \A q \in SpecCand : SpecEst(p) <= SpecEst(q)}

InClass ==
    IF Mutation = "cross-class" THEN {p \in Pools : SpecAdmitted(p)} ELSE SpecInClass
FreshIn == IF Mutation = "stale-as-fresh" THEN InClass ELSE {p \in InClass : fresh[p]}
Cand == IF FreshIn # {} THEN FreshIn ELSE InClass
Est(p) ==
    CASE Mutation = "ignore-run" -> start[p]
      [] Mutation = "ignore-wait" -> run[p]
      [] OTHER -> start[p] + run[p]
Best == {p \in Cand : \A q \in Cand : Est(p) <= Est(q)}

RECURSIVE SumOver(_, _, _)
SumOver(W, O, k) == IF k = 0 THEN 0 ELSE SumOver(W, O, k - 1) + W[O[k]]
TicketsUpTo(total) == 0..(IF total = 0 THEN 0 ELSE total - 1)

\* The engine's decision for ticket t in pool order O, given the best pools,
\* the total and the prefix sums pre of the weights in that order.
ChooseWith(best, total, O, pre, t) ==
    IF total = 0 THEN "hosted"
    ELSE IF Mutation = "priority" THEN CHOOSE p \in best : \A q \in best : p = A \/ q # A
    ELSE O[CHOOSE k \in 1..3 : t < pre[k] /\ \A j \in 1..(k - 1) : ~(t < pre[j])]

\* Every ticket's decision in pool order O. A pool's weight is its free
\* slots when it is among the best, otherwise zero; the weights and their
\* prefix sums are computed once per state.
ChoicesIn(O) ==
    LET best == Best
        w == [p \in Pools |-> IF p \in best THEN free[p] ELSE 0]
        total == SumOver(w, Order, 3)
        pre == [k \in 0..3 |-> SumOver(w, O, k)]
    IN [t \in TicketsUpTo(total) |-> ChooseWith(best, total, O, pre, t)]

Choices == LET c == ChoicesIn(Order) IN {c[t] : t \in DOMAIN c}
CountOf(c, p) == Cardinality({t \in DOMAIN c : c[t] = p})

Init ==
    /\ health \in [Pools -> {"healthy", "down"}]
    /\ fresh \in [Pools -> BOOLEAN]
    /\ start \in [Pools -> 0..1]
    /\ run \in [Pools -> 0..2]
    /\ free \in [Pools -> 0..1]
    /\ elig \in Eligibles

\* Init enumerates every combination of inputs to the stateless selector.
\* Every invariant depends on this input alone. Stutter after each input to
\* avoid regenerating the already enumerated combinations.
InvariantCheckNext == UNCHANGED vars

ChosenMinimal ==
    LET cand == SpecCand IN
    \A out \in Choices \cap Pools : \A q \in cand : SpecEst(out) <= SpecEst(q)
PriceClassKept == LET class == SpecClass IN \A out \in Choices \cap Pools : Class[out] = class
UnhealthyExcluded == \A out \in Choices \cap Pools : health[out] = "healthy" /\ free[out] > 0
FreshFirst == SpecFresh # {} => \A out \in Choices \cap Pools : fresh[out]
NoStarvation == (\E p \in Pools : SpecAdmitted(p)) => Choices \subseteq elig
HostedOnlyWhenNoCapacity == "hosted" \in Choices => \A p \in Pools : ~SpecAdmitted(p)
TieShare ==
    LET c == ChoicesIn(Order)
        best == SpecBest
    IN \A p \in Pools : CountOf(c, p) = IF p \in best THEN free[p] ELSE 0
OrderIndependent ==
    LET forward == ChoicesIn(Order)
        backward == ChoicesIn(Reversed)
    IN \A p \in Pools : CountOf(forward, p) = CountOf(backward, p)
=============================================================================
