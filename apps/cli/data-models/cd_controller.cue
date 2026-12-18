package controller

import "list"

#Id:    =~"^[A-Za-z0-9][A-Za-z0-9_./@+-]{0,127}$"
#Hash:  =~"^sha256:[0-9a-f]{64}$"
#Count: int & >=0 & <=9007199254740991
#Ref:   =~"^owner://[a-zA-Z0-9_-]{1,128}$"

#Dependency: {
	dependency:          #Id
	supportedClients:    {min: #Id, max: #Id}
	oldestActiveClient:  #Id
	proposedClient:      #Id
	currentSchema:       #Count
	proposedSchema:      #Count
	migration:           "none" | "expand" | "contract" | "destructive"
	compatibilityClosed: bool
	recoverySchema:      {min: #Count, max: #Count}
}

#Gateway: {
	legacyDigest:     #Hash
	approvals:        #Hash
	retention:        #Hash
	recovery:         #Hash
	observedRevision: #Id
	expectedRevision: #Id
	generation:       #Count
	version:          #Count
	approvedAt:       #Count
	expiresAt:        #Count
	allowed:          bool
	credentialsReady: bool
	writers!:         [...{version: #Count, drained: bool}]
	administrator:    #Id
	change?: {
		approval:    #Hash
		mode:        "off" | "shadow" | "enabled" | "stopped"
		comparison?: #Hash
		proposer:    #Hash
		approver:    #Hash
		approvedAt:  #Count
		expiresAt:   #Count
	}
}

#Baseline: {
	revision:    #Id
	windowStart: #Count
	windowEnd:   #Count
	numerator:   #Count
	denominator: #Count
}
#Observation: {
	baseline?:      #Baseline
	state?:         "available" | "pending" | "paused"
	operationId:    #Hash
	evidenceDigest: #Hash
	revision:       #Id
	observedAt:     #Count
	windowStart:    #Count
	windowEnd:      #Count
	numerator:      #Count
	denominator:    #Count
}

#ControllerTarget: {
	app:         #Id
	campId:      #Id
	provider!:   "netlify" | "vercel" | "apple" | "cloudflare" | "aws-lambda" | "google-play" | "desktop" | "kubernetes" | "yard"
	account:     #Id
	project:     #Id
	resourceId:  =~"^(https://)?[a-zA-Z0-9][a-zA-Z0-9_.-]{0,252}$"
	environment: "candidate" | "production"
}

#WorkerVersion: {
	versionId:      =~"^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$"
	moduleDigest:   #Hash
	bindingsDigest: #Hash
	etag:           #Id
}
#WorkerShift: {
	candidate: #WorkerVersion
	previous:  #WorkerVersion
}
#LambdaShift: {
	alias:               #Id
	ownershipRef:        #Hash
	executionRoleArn:    =~"^arn:aws:iam::[0-9]{12}:role/[A-Za-z0-9_./+=,@-]+$"
	architecture:        "arm64" | "x86_64"
	memoryMb:            int & >=128 & <=10240
	timeoutSeconds:      int & >=1 & <=900
	reservedConcurrency: int & >0 & <=100000
	digest:              #Hash
	imageUri?:           string
	runtime?:            #Id
	handler?:            #Id
}
#ClusterImage: {
	profileRef:    =~"^clusterprofile/[a-z0-9.-]+/[a-z0-9.-]+/[A-Za-z0-9._-]+$"
	server:        =~"^https://[A-Za-z0-9.:-]+$"
	name:          #Id
	container:     #Id
	previousImage: string
	image:         string
}
#SignedNativeProof: {
	tenant:         #Id
	releaseId:      #Hash
	memberKey:      #Id
	credentialRef:  #Ref
	configuration:  #Hash
	sourceEvidence: #Hash
	payload:        #Hash
	signerIdentity: string & !=""
	platformSigner: string & !=""
	verifiedAt:     #Count
	expiresAt:      #Count
}
#Quote: {
	currency:      =~"^[A-Z]{3}$"
	costMinor:     #Count
	reservedMinor: #Count
	expiresAt:     #Count
}
#HostedRestore: {
	priorOperationId:   #Hash
	currentOperationId: #Hash
}
#ManagedRelease: {
	required?:          bool
	independent?:       bool
	dependsOn?:         [...#Id] & list.MaxItems(31) & list.UniqueItems()
	canaryPercent?:     5 | 25 | 100
	originHold?:        #Hash
	history?:           [...#Observation] & list.MaxItems(512)
	worker?:            #WorkerShift
	lambda?:            #LambdaShift
	cluster?:           #ClusterImage
	signedProof?:       {payload: string, signature: =~"^[a-zA-Z0-9+/]{86}==$"}
	tenant:             #Id
	releaseId:          #Hash
	memberKey:          #Id
	target:             #ControllerTarget
	credentialRef:      #Ref
	deployId?:          #Id
	selectionJson?:     string
	os:                 "linux" | "darwin" | "win32" | "ios" | "android" | "portable"
	arch:               "arm64" | "x64" | "universal"
	mediaType:          #Id
	runtime:            #Id
	stepId:             #Id
	predecessorId:      #Id
	stateVersion:       #Id
	approvalScope:      #Id
	secretVersion:      #Hash
	sourceEvidence:     #Hash
	capabilityRevision: #Id
	generation:         #Count
	observedAt:         #Count
	expiresAt:          #Count
	policyDigest:       #Hash
	revision:           #Id
	healthSource:       #Id
	dependencies!:      [...#Dependency] & list.MinItems(1) & list.MaxItems(128)
	costMinor:          #Count
	ceilingMinor:       #Count
	currency:           =~"^[A-Z]{3}$"
	quote:              #Quote
	windowOpen:         bool
	rollbackHeld:       bool
	gate?:              #Gateway
	observation?:       #Observation
}
#CdController: {
	v!:      1
	tenant:  #Id
	active?: #ManagedRelease
	steps?:  [...#ManagedRelease] & list.MinItems(1) & list.MaxItems(32)
}

#ReleasePolicy: {
	history?:           [...#Observation] & list.MaxItems(512)
	credentialRef:      #Ref
	mediaType:          #Id
	runtime:            #Id
	stepId:             #Id
	stateVersion:       #Id
	approvalScope:      #Id
	secretVersion:      #Hash
	capabilityRevision: #Id
	generation:         #Count
	observedAt:         #Count
	expiresAt:          #Count
	policyDigest:       #Hash
	healthSource:       #Id
	dependencies!:      [...#Dependency] & list.MinItems(1) & list.MaxItems(128)
	costMinor:          #Count
	ceilingMinor:       #Count
	currency:           =~"^[A-Z]{3}$"
	quote:              #Quote
	windowOpen:         bool
	rollbackHeld:       bool
	gate?:              #Gateway
	observation?:       #Observation
}
#YardProfile: {
	v!:     1
	tenant: #Id
	yard: {
		app:            #Id
		campId:         #Id
		memberKey:      #Id
		topologyDigest: #Hash
		grantsDigest:   #Hash
		requireProbe?:  bool
		policy:         #ReleasePolicy
	}
}
#YardAssignment: {
	tenant:         #Id
	releaseId:      #Hash
	memberKey:      #Id
	target:         #ControllerTarget
	os:             "linux" | "darwin" | "win32" | "ios" | "android" | "portable"
	arch:           "arm64" | "x64" | "universal"
	predecessorId:  #Id
	sourceEvidence: #Hash
	revision:       #Id
	kind!:          "static" | "service" | "oci" | "worker" | "lambda" | "native"
	scopeDigest:    #Hash
}
#YardRecord: {
	v!:        1
	sequence:  #Count
	current?:  #YardAssignment
	previous?: #YardAssignment
}
