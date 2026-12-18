----------------------- MODULE WebSocketCompositionBound -----------------------
EXTENDS Naturals, FiniteSets
VARIABLES epoch, tokens, bound, boundEpoch, wrong
vars == <<epoch, tokens, bound, boundEpoch, wrong>>
Init == /\ epoch = 0 /\ tokens = {} /\ bound = FALSE /\ boundEpoch = 0 /\ wrong = FALSE
Start(owner) == /\ owner \in 1..2 /\ epoch < 2 /\ ~bound
                /\ epoch' = epoch + 1
                /\ tokens' = tokens \cup {[generation |-> epoch + 1, host |-> owner]}
                /\ UNCHANGED <<bound, boundEpoch, wrong>>
Bind(token) == /\ token \in tokens /\ ~bound
               /\ token.generation = epoch /\ token.host = 1
               /\ bound' = TRUE /\ boundEpoch' = epoch
               /\ wrong' = (token.generation # epoch \/ token.host # 1)
               /\ UNCHANGED <<epoch, tokens>>
Next == (\E owner \in 1..2: Start(owner)) \/ (\E token \in tokens: Bind(token))
Spec == Init /\ [][Next]_vars
TypeOK == /\ epoch \in 0..2 /\ boundEpoch \in 0..2 /\ bound \in BOOLEAN /\ wrong \in BOOLEAN
          /\ tokens \subseteq [generation : 1..2, host : 1..2]
ValidBinding == ~wrong
StableBinding == bound => epoch = boundEpoch
WitnessBound == ~bound
WitnessAliasRestart == epoch # 2
=============================================================================
