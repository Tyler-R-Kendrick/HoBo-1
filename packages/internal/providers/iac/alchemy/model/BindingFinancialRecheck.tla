------------------------ MODULE BindingFinancialRecheck ------------------------
EXTENDS Naturals
VARIABLES phase, mode, coverageValid, priceComplete, unpricedAllowed,
          authorityLive, verifiedAuthority, stateStable, planMatches, subjectMatches, started
vars == <<phase, mode, coverageValid, priceComplete, unpricedAllowed,
          authorityLive, verifiedAuthority, stateStable, planMatches, subjectMatches, started>>
Init == /\ phase = "plan" /\ mode \in {"bounded", "unpriced"}
        /\ coverageValid \in BOOLEAN /\ priceComplete \in BOOLEAN
        /\ unpricedAllowed \in BOOLEAN /\ authorityLive \in BOOLEAN
        /\ stateStable \in BOOLEAN /\ planMatches = TRUE
        /\ subjectMatches = TRUE /\ started = FALSE /\ verifiedAuthority = FALSE
Admit == /\ phase = "plan"
         /\ phase' = IF coverageValid /\
              (IF mode = "bounded" THEN priceComplete ELSE unpricedAllowed)
                     THEN "admitted" ELSE "denied"
         /\ UNCHANGED <<mode, coverageValid, priceComplete, unpricedAllowed,
                        authorityLive, verifiedAuthority, stateStable, planMatches, subjectMatches, started>>
Verify == /\ phase = "admitted"
          /\ phase' = IF authorityLive THEN "verified" ELSE "held"
          /\ verifiedAuthority' = authorityLive
          /\ UNCHANGED <<mode, coverageValid, priceComplete, unpricedAllowed,
                         authorityLive, stateStable, planMatches, subjectMatches, started>>
Scan == /\ phase = "verified"
        /\ phase' = IF stateStable THEN "scanned" ELSE "held"
        /\ UNCHANGED <<mode, coverageValid, priceComplete, unpricedAllowed,
                       authorityLive, verifiedAuthority, stateStable, planMatches, subjectMatches, started>>
ChangePlan == /\ phase \in {"admitted", "verified", "scanned"} /\ planMatches
              /\ planMatches' = FALSE
              /\ UNCHANGED <<phase, mode, coverageValid, priceComplete, unpricedAllowed,
                             authorityLive, verifiedAuthority, stateStable, subjectMatches, started>>
ChangeSubject == /\ phase \in {"admitted", "verified", "scanned"} /\ subjectMatches
                 /\ subjectMatches' = FALSE
                 /\ UNCHANGED <<phase, mode, coverageValid, priceComplete, unpricedAllowed,
                                authorityLive, verifiedAuthority, stateStable, planMatches, started>>
RevokeAuthority == /\ phase \in {"admitted", "started"} /\ authorityLive
                   /\ authorityLive' = FALSE
                   /\ UNCHANGED <<phase, mode, coverageValid, priceComplete, unpricedAllowed,
                                  verifiedAuthority, stateStable, planMatches, subjectMatches, started>>
Start == /\ phase = "scanned"
         /\ phase' = IF planMatches /\ subjectMatches THEN "started" ELSE "held"
         /\ started' = (phase' = "started")
         /\ UNCHANGED <<mode, coverageValid, priceComplete, unpricedAllowed,
                        authorityLive, verifiedAuthority, stateStable, planMatches, subjectMatches>>
Complete == /\ phase = "started"
            /\ phase' \in IF authorityLive THEN {"complete", "held"} ELSE {"held"}
            /\ UNCHANGED <<mode, coverageValid, priceComplete, unpricedAllowed,
                           authorityLive, verifiedAuthority, stateStable, planMatches, subjectMatches, started>>
Next == Admit \/ Verify \/ Scan \/ ChangePlan \/ ChangeSubject \/ RevokeAuthority \/ Start \/ Complete
Spec == Init /\ [][Next]_vars
TypeOK == /\ phase \in {"plan", "denied", "admitted", "verified", "scanned", "started", "complete", "held"}
          /\ mode \in {"bounded", "unpriced"}
          /\ coverageValid \in BOOLEAN /\ priceComplete \in BOOLEAN
          /\ unpricedAllowed \in BOOLEAN /\ authorityLive \in BOOLEAN
          /\ verifiedAuthority \in BOOLEAN /\ stateStable \in BOOLEAN /\ planMatches \in BOOLEAN
          /\ subjectMatches \in BOOLEAN /\ started \in BOOLEAN
SafeStart == started => /\ coverageValid /\ verifiedAuthority /\ stateStable
                         /\ planMatches /\ subjectMatches
                         /\ ((mode = "bounded" /\ priceComplete) \/ (mode = "unpriced" /\ unpricedAllowed))
CompletedWithAuthority == phase = "complete" => authorityLive
MissingPriceWitness == ~(phase = "denied" /\ mode = "bounded" /\ ~priceComplete)
UnpricedWitness == ~(phase = "started" /\ mode = "unpriced" /\ ~priceComplete)
ChangedPlanWitness == ~(phase = "held" /\ ~planMatches)
ChangedSubjectWitness == ~(phase = "held" /\ ~subjectMatches)
UncertainWitness == ~(phase = "held" /\ started)
RevokedWitness == ~(phase = "held" /\ started /\ ~authorityLive)
=============================================================================
