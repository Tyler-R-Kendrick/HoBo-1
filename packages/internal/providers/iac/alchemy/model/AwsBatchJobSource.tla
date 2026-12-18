---------------------- MODULE AwsBatchJobSource ----------------------
EXTENDS Naturals
VARIABLES phase, imageMatches, fence, inputValid, handlerSucceeds, runs, unsafeDeploy, invalidRun, outcome
vars == <<phase, imageMatches, fence, inputValid, handlerSucceeds, runs, unsafeDeploy, invalidRun, outcome>>
Init == /\ phase = "unbound" /\ imageMatches \in BOOLEAN /\ fence = TRUE
        /\ inputValid \in BOOLEAN /\ handlerSucceeds \in BOOLEAN /\ runs = 0
        /\ unsafeDeploy = FALSE /\ invalidRun = FALSE /\ outcome = "none"
Bind == /\ phase = "unbound" /\ imageMatches /\ fence /\ phase' = "bound"
        /\ UNCHANGED <<imageMatches, fence, inputValid, handlerSucceeds, runs, unsafeDeploy, invalidRun, outcome>>
Withdraw == /\ fence /\ fence' = FALSE
            /\ UNCHANGED <<phase, imageMatches, inputValid, handlerSucceeds, runs, unsafeDeploy, invalidRun, outcome>>
Deploy == /\ phase = "bound" /\ imageMatches /\ fence /\ phase' = "deployed"
          /\ unsafeDeploy' = (~imageMatches \/ ~fence)
          /\ UNCHANGED <<imageMatches, fence, inputValid, handlerSucceeds, runs, invalidRun, outcome>>
Start == /\ phase = "deployed" /\ inputValid /\ phase' = "running" /\ runs' = runs + 1
         /\ invalidRun' = ~inputValid
         /\ UNCHANGED <<imageMatches, fence, inputValid, handlerSucceeds, unsafeDeploy, outcome>>
Reject == /\ phase = "deployed" /\ ~inputValid /\ phase' = "done" /\ outcome' = "invalid"
          /\ UNCHANGED <<imageMatches, fence, inputValid, handlerSucceeds, runs, unsafeDeploy, invalidRun>>
Finish == /\ phase = "running" /\ phase' = "done"
          /\ outcome' = IF handlerSucceeds THEN "completed" ELSE "failed"
          /\ UNCHANGED <<imageMatches, fence, inputValid, handlerSucceeds, runs, unsafeDeploy, invalidRun>>
Next == Bind \/ Withdraw \/ Deploy \/ Start \/ Reject \/ Finish
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in {"unbound", "bound", "deployed", "running", "done"}
          /\ imageMatches \in BOOLEAN /\ fence \in BOOLEAN /\ inputValid \in BOOLEAN /\ handlerSucceeds \in BOOLEAN
          /\ runs \in 0..1 /\ unsafeDeploy \in BOOLEAN /\ invalidRun \in BOOLEAN
          /\ outcome \in {"none", "invalid", "completed", "failed"}
VerifiedDeployment == ~unsafeDeploy
ValidInputOnly == ~invalidRun
CompletionMeansSuccess == outcome = "completed" => handlerSucceeds
WitnessCompleted == outcome # "completed"
WitnessFailed == outcome # "failed"
WitnessInvalid == outcome # "invalid"
=============================================================================
