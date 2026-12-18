package control_api

#ProjectName: string & =~"^[A-Za-z0-9][A-Za-z0-9._:-]{0,95}$"
#ProjectTime: int & >=0 & <=9007199254740991
#ProjectSeq:  int & >=1 & <=9007199254740991
#ProjectRevision: {
	revision: #ProjectName
	seq:      #ProjectSeq
	at:       #ProjectTime
}
#PastExposure: {
	revision: #ProjectName
	advisory: #ProjectName
	node:     #ProjectName
	at:       #ProjectTime
}
#Exposure: {
	advisory: #ProjectName
	status:   "unknown" | "affected" | "fixed" | "stale"
	observed: #ProjectTime
	action:   string & !=""
}
#ServiceHealth: {
	id:           #ProjectName
	health:       "healthy" | "unknown" | "failed"
	observed:     #ProjectTime | null
	affected:     bool
	owner:        #ProjectName
	storage:      [...#ProjectName]
	routes:       [...#ProjectName]
	dependencies: [...#ProjectName]
	notices:      [...#Exposure]
	action:       string & !=""
}
#ProjectSnapshot: {
	project:      #ProjectName
	environment:  #ProjectName
	seq:          #ProjectTime
	partial:      bool
	revision:     #ProjectName | null
	releaseState: "requested" | "planned" | "rejected" | "deployed" | "rolling-back" | "pruning" | "rolled-back" | "needs-human" | "unknown"
	revisions:    [...#ProjectRevision]
	audit:        [...#PastExposure]
	services:     [...#ServiceHealth]
}
#ProjectEvent: {
	ordinal:    #ProjectSeq
	at:         #ProjectTime
	request:    string & =~"^[a-f0-9]{24}$"
	revision:   #ProjectName
	service:    #ProjectName
	status:     int & >=100 & <=599
	durationMs: number & >=0 & <=86400000
}
#MissingSamples: {
	from: #ProjectSeq
	to:   #ProjectSeq
}
#ProjectAlert: {
	service: #ProjectName
	status:  "pending" | "accepted" | "unknown" | "failed"
}
#ProjectWindow: {
	cursor:    #ProjectTime
	restarted: bool
	gaps:      [...#MissingSamples]
	alerts:    [...#ProjectAlert]
	total:     int & >=0 & <=4096
	failures:  int & >=0 & <=4096
	events:    [...#ProjectEvent]
}
#ProjectCursor: string & =~"^(0|[1-9][0-9]{0,15})$"
