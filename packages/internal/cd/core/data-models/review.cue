package review

#Positive:   int & >=1 & <=9007199254740991
#Camp:       string & =~"^[A-Za-z0-9][A-Za-z0-9._-]{0,127}$"
#Repository: string & =~"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"
#Host:       string & =~"^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$"
#Identity:   string & =~"^[A-Za-z0-9][A-Za-z0-9._:-]{0,252}$"
#PreviewReservation: {
	tenant!:              #Identity
	repository!:          #Repository
	pull!:                int & >=1 & <=4294967295
	sourceCampId!:        #Camp
	campId!:              #Camp
	freightId!:           #Identity
	commit!:              string & =~"^[a-f0-9]{40}$"
	hostname!:            #Host
	dataNamespace!:       string & =~"^pr-[a-f0-9]{32}-data$"
	credentialNamespace!: string & =~"^pr-[a-f0-9]{32}-secrets$"
	seed!:                "synthetic"
	expiresAtMs!:         #Positive
	ceilingMicros!:       #Positive
}
#PreviewPolicy: {
	tenant!:                 #Identity
	repository!:             #Repository
	sourceCampId!:           #Camp
	zone!:                   #Host
	ttlMs!:                  #Positive
	limitMicros!:            #Positive
	maximumPerLaunchMicros!: #Positive
}
#ReleasePolicy: {
	pipeline!:       #Identity
	stagingNode!:    #Identity
	productionNode!: #Identity
	preview!:        #Camp
	staging!:        #Camp
	production!:     #Camp
	freightId!:      #Identity
	digest!:         string & =~"^sha256:[a-f0-9]{64}$"
	compatibility!:  "unchanged" | "expand-compatible" | "irreversible"
	maxAgeMs!:       #Positive
	waitMs!:         #Positive
	minHealthy!:     int & >=1 & <=4294967295
	deadlineMs!:     #Positive
}

#PreviewHead: {
	state!:   "open" | "closed" | "cancelled"
	commit!:  string & =~"^([a-f0-9]{40})?$"
	trusted!: bool
}
#PreviewObservation: {
	state!:          "pending" | "ready" | "failed" | "draining"
	published!:      bool
	residualMicros!: int & >=0 & <=9007199254740991
}

#ReleaseObservation: {
	setId!:        string & !=""
	digest!:       string & =~"^sha256:[a-f0-9]{64}$"
	observedAtMs!: int & >=0 & <=9007199254740991
	healthy!:      bool
	consecutive!:  int & >=0 & <=4294967295
}
