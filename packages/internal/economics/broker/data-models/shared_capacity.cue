package capacity

#CapacityVector: {
	cpuMilli:     uint32
	memoryMib:    uint32
	serviceSlots: uint32
	storageMib:   uint32
}

#CapacitySupply: {
	generation:    uint32 & >0
	usable:        #CapacityVector
	canSleep:      bool
	canWake:       bool
	scheduledWake: bool
}

#CapacityDemand: {
	environment:     string & =~"^[a-zA-Z0-9_.:/-]{1,160}$"
	workload:        string & =~"^[a-zA-Z0-9_.:/-]{1,160}$"
	resources:       #CapacityVector & {serviceSlots: >0}
	phase:           "running" | "idle" | "stopped"
	statefulWriter:  bool
	activeJob:       bool
	scheduled:       bool
	runningMicros?:  uint32
	idleMicros?:     uint32
	retainedMicros?: uint32
}
