package data_models

#Key:    string & !=""
#Micros: string & =~"^(0|[1-9][0-9]{0,39})$"
#Resource: {
	id:              #Key
	from:            #Key
	to:              #Key
	region:          #Key
	domains:         [#Key, ...#Key]
	capacity:        uint32
	latencyMs:       uint32
	queueMsPerUnit?: uint32
	recoveryMs:      uint32
	fixedMicros:     #Micros
	unitMicros:      #Micros
	observedAt:      uint32
	healthy:         bool
}
#Path: {
	epoch?:  uint32
	id:      #Key
	hops:    [#Key, ...#Key]
	lagMs?:  uint32
	fenced?: bool
	voters:  [...#Key]
}
#Demand: {
	epoch?:          uint32
	id:              #Key
	source:          #Key
	units:           uint32 & >0
	maxLatencyMs:    uint32
	paths:           [#Path, ...#Path]
	incumbent?:      #Key
	movementMicros?: #Micros
	lockedUntil?:    uint32
	writer?:         #Key
	quorum?:         uint32 & >0
}
#Event: {
	latencyBps?:    uint32 & >0
	capacityBps?:   uint32 & <=10000
	id:             #Key
	probabilityBps: uint32 & <=10000
	required:       bool
	failed:         [...#Key]
	detectionMs:    uint32
}
#Network: {
	now:             uint32
	maxAge:          uint32
	budgetMicros:    string & =~"^(0|[1-9][0-9]{0,39})$"
	availabilityBps: uint32 & <=10000
	rpoMs:           uint32
	rtoMs:           uint32
	regions:         [#Key, ...#Key]
	limit:           uint32 & >0 & <=1000000
	objective:       "cost" | "latency" | "risk"
	resources:       [#Resource, ...#Resource]
	demands:         [#Demand, ...#Demand]
	events:          [#Event, ...#Event]
}
