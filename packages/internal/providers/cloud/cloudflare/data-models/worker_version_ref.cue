package data_models

#WorkerVersionId:        string & =~"^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$"
#WorkerVersionDigest:    string & =~"^sha256:[a-f0-9]{64}$"
#WorkerVersionOperation: string & =~"^[a-zA-Z0-9._:-]{1,128}$"

#WorkerVersionRef: {
	accountId:      =~"^[a-f0-9]{32}$"
	scriptName:     =~"^[a-z0-9_][a-z0-9_-]{0,62}$"
	versionId:      #WorkerVersionId
	moduleDigest:   #WorkerVersionDigest
	bindingsDigest: #WorkerVersionDigest
	etag:           =~"^[A-Za-z0-9_-]{1,128}$"
}

#WorkerVersionUpload: {
	base:                 #WorkerVersionRef
	expectedDeploymentId: #WorkerVersionId
	operationId:          #WorkerVersionOperation
	mainModule:           =~"^[a-zA-Z0-9_-][a-zA-Z0-9_.-]{0,123}[.]m?js$"
	moduleDigest:         #WorkerVersionDigest
}

#WorkerAllocationStep: {
	previous:             #WorkerVersionRef
	candidate:            #WorkerVersionRef
	expectedDeploymentId: #WorkerVersionId
	operationId:          #WorkerVersionOperation
	previousPercent:      int & >=0 & <=100
	candidatePercent:     int & >=0 & <=100
}

#WorkerAllocationObservation: {
	deploymentId:           #WorkerVersionId
	requestedDeploymentId?: #WorkerVersionId
	previousVersionId:      #WorkerVersionId
	candidateVersionId:     #WorkerVersionId
	previousPercent:        int & >=0 & <=100
	candidatePercent:       int & >=0 & <=100
	status:                 "observed" | "pending"
}
