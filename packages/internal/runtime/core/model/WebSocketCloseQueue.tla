---------------------- MODULE WebSocketCloseQueue ----------------------
EXTENDS Naturals
CONSTANT Max
VARIABLES phase, pending, admitted, completed, processed
vars == <<phase, pending, admitted, completed, processed>>
Init == /\ phase = "idle" /\ pending \in 0..Max /\ admitted = pending
        /\ completed = 0 /\ processed = 0
Enqueue == /\ phase # "retired" /\ pending < Max /\ admitted < 2 * Max
           /\ pending' = pending + 1 /\ admitted' = admitted + 1
           /\ UNCHANGED <<phase, completed, processed>>
Begin == /\ phase = "idle" /\ pending > 0 /\ phase' = "flushing" /\ processed' = 0
         /\ UNCHANGED <<pending, admitted, completed>>
Process == /\ phase = "flushing" /\ pending > 0 /\ processed < Max
           /\ pending' = pending - 1 /\ completed' = completed + 1 /\ processed' = processed + 1
           /\ UNCHANGED <<phase, admitted>>
Yield == /\ phase = "flushing" /\ (pending = 0 \/ processed = Max) /\ phase' = "idle"
         /\ UNCHANGED <<pending, admitted, completed, processed>>
Overflow == /\ phase # "retired" /\ pending = Max /\ phase' = "retired"
            /\ UNCHANGED <<pending, admitted, completed, processed>>
Spec == Init /\ [][Enqueue \/ Begin \/ Process \/ Yield \/ Overflow]_vars
TypeOK == /\ phase \in {"idle", "flushing", "retired"} /\ pending \in 0..Max
          /\ admitted \in 0..(2 * Max) /\ completed \in 0..(2 * Max)
          /\ processed \in Nat
Conservation == admitted = pending + completed
PassBound == processed <= Max
OverflowRetires == phase = "retired" => pending = Max
WitnessResume == ~(phase = "idle" /\ pending > 0 /\ processed = Max)
WitnessArrivalDuringFlush == ~(phase = "flushing" /\ pending > 0 /\ processed > 0 /\ admitted > Max)
WitnessOverflow == ~(phase = "retired")
=============================================================================
