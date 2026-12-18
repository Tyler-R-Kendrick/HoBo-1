package approved_move

#MoveId:     string & =~"^[a-z0-9][a-z0-9_-]{0,62}$"
#MoveDigest: string & =~"^[a-f0-9]{64}$"
#MoveInt:    int & >=0 & <=9007199254740991

#MoveCandidate: {
	id:                         #MoveId
	endpointDigest:             #MoveDigest
	quoteDigest:                #MoveDigest
	evidenceDigest:             #MoveDigest
	observedAtMs:               #MoveInt
	validUntilMs:               #MoveInt
	creditExpiresAtMs:          #MoveInt
	remainingCreditsMicros:     #MoveInt
	estimatedMonthlyCostMicros: #MoveInt
	healthy:                    bool
	verified:                   bool
	capabilities:               [...#MoveId]
}

#MoveSnapshot: {
	workload:            #MoveId
	snapshotDigest:      #MoveDigest
	policyDigest:        #MoveDigest
	stateful:            bool
	budgetCeilingMicros: #MoveInt
	minimumSavingMicros: #MoveInt
	holdMs:              #MoveInt
	maxAgeMs:            #MoveInt & >0
	required:            [...#MoveId]
	offers:              [#MoveCandidate, ...#MoveCandidate]
}

#ApprovedMove: {
	workload:       #MoveId
	revision:       uint32 & >0
	previous:       #MoveId
	target:         #MoveId
	targetDigest:   #MoveDigest
	previousDigest: #MoveDigest
	decisionDigest: #MoveDigest
	cause:          "health" | "budget" | "lower-estimate" | "capability" | "undo"
	changedAtMs:    #MoveInt
	undoAction:     "review-previous-target"
	gatewayDigest:  #MoveDigest
	expiresAtMs:    #MoveInt
	signature:      string & =~"^[a-f0-9]{128}$"
}
