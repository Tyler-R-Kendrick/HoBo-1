--------------------- MODULE WebSocketOutboundEvents ---------------------
EXTENDS Naturals, Sequences
VARIABLES pending, received, processed, delivered, busy, retired, overlap, overflow, closing, afterClose
vars == <<pending, received, processed, delivered, busy, retired, overlap, overflow, closing, afterClose>>
events == <<"message1", "message2", "close">>
capacity == 2
Init == /\ pending = <<>> /\ received = 0 /\ processed = <<>> /\ delivered = <<>>
        /\ busy = FALSE /\ retired = FALSE /\ overlap = FALSE /\ overflow = FALSE
        /\ closing = FALSE /\ afterClose = FALSE
Receive == /\ ~retired /\ received < Len(events)
           /\ received' = received + 1
           /\ IF Len(pending) < capacity
                 THEN /\ pending' = Append(pending, events[received + 1])
                      /\ UNCHANGED <<retired, overflow>>
                 ELSE /\ retired' = TRUE /\ overflow' = TRUE /\ UNCHANGED pending
           /\ UNCHANGED <<processed, delivered, busy, overlap, closing, afterClose>>
Deliver == /\ ~retired /\ ~busy /\ Len(pending) > 0
           /\ processed' = Append(processed, Head(pending)) /\ pending' = Tail(pending)
           /\ overlap' = (overlap \/ busy)
           /\ IF closing /\ Head(pending) # "close"
                 THEN /\ delivered' = delivered /\ busy' = FALSE /\ afterClose' = afterClose
                 ELSE /\ delivered' = Append(delivered, Head(pending)) /\ busy' = TRUE
                      /\ afterClose' = (afterClose \/ (closing /\ Head(pending) # "close"))
           /\ UNCHANGED <<received, retired, overflow, closing>>
Complete == /\ busy /\ busy' = FALSE
            /\ UNCHANGED <<pending, received, processed, delivered, retired, overlap, overflow, closing, afterClose>>
StartInbound == /\ ~busy /\ busy' = TRUE
                /\ UNCHANGED <<pending, received, processed, delivered, retired, overlap, overflow, closing, afterClose>>
LocalClose == /\ ~closing /\ closing' = TRUE
              /\ UNCHANGED <<pending, received, processed, delivered, busy, retired, overlap, overflow, afterClose>>
Spec == Init /\ [][Receive \/ Deliver \/ Complete \/ StartInbound \/ LocalClose]_vars
TypeOK == /\ pending \in Seq({"message1", "message2", "close"})
          /\ received \in 0..Len(events) /\ processed \in Seq({"message1", "message2", "close"})
          /\ delivered \in Seq({"message1", "message2", "close"})
          /\ busy \in BOOLEAN /\ retired \in BOOLEAN /\ overlap \in BOOLEAN /\ overflow \in BOOLEAN
          /\ closing \in BOOLEAN /\ afterClose \in BOOLEAN
CapacityBound == Len(pending) <= capacity
Ordered == processed = SubSeq(events, 1, Len(processed))
NoOverlap == ~overlap
OverflowRetires == overflow => retired
NoMessageAfterClose == ~afterClose
WitnessOverflow == ~overflow
WitnessClose == ~(Len(delivered) = Len(events))
WitnessDropped == ~(closing /\ Len(processed) > Len(delivered))
=============================================================================
