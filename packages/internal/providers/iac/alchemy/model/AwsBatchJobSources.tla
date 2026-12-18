---------------------- MODULE AwsBatchJobSources ----------------------
EXTENDS FiniteSets
CONSTANT Jobs
VARIABLES selected, phase, unsafe
vars == <<selected, phase, unsafe>>
Init == /\ selected \in [Jobs -> (Jobs \cup {"missing"})]
        /\ phase = "unbound" /\ unsafe = FALSE
Exact == \A job \in Jobs: selected[job] = job
Bind == /\ phase = "unbound" /\ Exact /\ phase' = "bound"
        /\ unsafe' = ~Exact /\ UNCHANGED selected
Next == Bind
Spec == Init /\ [][Next]_vars
TypeOK == /\ selected \in [Jobs -> (Jobs \cup {"missing"})]
          /\ phase \in {"unbound", "bound"} /\ unsafe \in BOOLEAN
ExactBinding == ~unsafe
WitnessBound == phase # "bound"
=============================================================================
