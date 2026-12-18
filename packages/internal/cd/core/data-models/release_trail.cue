package releasetrail

import "list"

#Digest: =~"^sha256:[0-9a-f]{64}$"
#Name:   =~"^[A-Za-z0-9][A-Za-z0-9_+:./-]{0,255}$" & !~"://"
#Set:    =~"^set_[0-9a-z]{8,64}$"
#Entry: {
	position:          =~"^[1-9][0-9]{0,19}$"
	at:                =~"^[0-9]{4}-[0-9]{2}-[0-9]{2}T[0-9]{2}:[0-9]{2}:[0-9]{2}(\\.[0-9]+)?Z$"
	type:              "promotion.requested" | "gate.decided" | "promotion.failed" | "promotion.superseded" | "promotion.promoted" | "recovery.applied" | "trail.Planned" | "trail.Validated" | "deployment.ReconcileBlocked" | "deployment.Converged" | "traffic.requested" | "traffic.observed" | "traffic.restored" | "data.verified" | "data.held" | "data.restored" | "data.transferred" | "data.failed"
	releaseId:         #Digest
	planId:            #Digest
	stepId:            #Name
	memberKey:         #Name
	targetId:          #Digest
	freightId:         #Digest
	camp:              #Name
	station:           #Name
	junction:          #Name
	yard:              #Name
	dependencyIds:     [...#Name] & list.MaxItems(1024)
	gateDecisionId?:   #Name
	setId?:            #Set
	predecessorSetId?: #Set
	planHash?:         #Digest
	sourceCamp?:       #Name
	sourceYard?:       #Name
	sourceSetId?:      #Set
	provider?:         #Name
	productId?:        #Name
	service?:          #Name
	binding?:          #Name
	dependsOn?:        [...#Name] & list.MaxItems(32)
	trailHash?:        #Digest
	artifactDigest?:   #Digest
	physicalIdHash?:   #Digest
	reason?:           #Name
	percent?:          int & >=0 & <=100
	authority?:        "source" | "target" | "unknown"
	generation?:       int & >=0 & <=9007199254740991
	migration?:        #Digest
}

#TrafficRestored: {
	camp:      #Name
	freightId: #Digest
	setId:     #Set
}
#AuthorityObserved: {
	camp:        #Name
	freightId:   #Digest
	promotionId: #Name
	state:       "data.verified" | "data.held" | "data.restored" | "data.transferred" | "data.failed"
	migration:   #Digest
	authority:   "source" | "target" | "unknown"
	generation?: int & >=0 & <=9007199254740991
}
