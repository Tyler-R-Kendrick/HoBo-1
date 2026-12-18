package ci

import "list"

#SandboxAllowance: {
	cpuVcpuMs:          int & >=0
	memoryMbMs:         int & >=0
	egressBytes:        int & >=0
	creations:          int & >=0
	proxyBytes:         int & >=0
	proxySessions:      int & >=0
	proxyControlCalls?: int & >=0
}
#SandboxPricing: {
	vcpus:                        int & >=1 & <=32
	memoryMb:                     int & >=1 & <=1048576
	cpuMicrosPerVcpuHour:         int & >=1
	memoryMicrosPerGbHour:        int & >=1
	creationMicros:               int & >=1
	egressMicrosPerGb:            int & >=1
	maxEgressBytes:               int & >=1
	proxyMicrosPerGb:             int & >=1
	proxyFixedMicros:             int & >=1
	networkHeadroomBytes:         int & >=1
	bootstrapFixedMicros:         int & >=1
	proxyVmRequired?:             bool
	proxyVmVcpus?:                int & >=0 & <=32
	proxyVmMemoryMb?:             int & >=0 & <=1048576
	proxyVmExtraMs?:              int & >=0
	proxyVmNetworkBytes?:         int & >=0
	proxyVmNetworkHeadroomBytes?: int & >=0
	region?:                      string
	proxyControlMaxCalls?:        int & >=0
	proxyControlCallMicros?:      int & >=0
	plan?:                        "" | "hobby" | "pro" | "enterprise"
}
#SandboxMeasuredUsage: {
	sessionId:    string & !=""
	cpuMs:        int & >=0
	durationMs:   int & >=0
	memoryMb:     int & >=1
	vcpus:        int & >=1
	egressBytes:  int & >=0
	ingressBytes: int & >=0
	stoppedAt:    string & !=""
}
#Offer: {
	id:                   string & !=""
	provider:             string & =~"^[A-Za-z0-9_-]{1,80}$"
	providerAccountId:    string & !=""
	enabled:              bool
	runsOn:               string & !=""
	freeMinutes:          number & >=0
	priceMicrosPerMinute: int & >=0
	budgetMicros:         int & >=0
	spentMicros:          int & >=0
	concurrency:          int & >=1 & <=1000
	observedAt:           string & !=""
	validUntil:           string & !=""
	sourceUrl:            string & =~"^https://"
	bridgeAcknowledged:   bool
	backend:              string & =~"^[A-Za-z0-9_-]{1,80}$"
	sandboxPricing?:      #SandboxPricing
	sandboxAllowance?:    #SandboxAllowance
}
#Account: {
	id:                string & !=""
	budgetMicros:      int & >=0
	spentMicros:       int & >=0
	maxRuntimeMinutes: int & >=1 & <=330
	startupMinutes:    int & >=1 & <=20
	offers:            [...#Offer]
	usageObservedAt?:  string
	routingSignalCycles?: [string]:  int & >0 & <=4294967295
	routingSignalCrossed?: [string]: bool
	routingStrategy?: "" | "min-cost" | "maximize-credits"
	budgetPolicy?:    #CommonBudgetPolicyJson
}
#Connection: {
	accountId:                     string & !=""
	repository:                    string & =~"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"
	repositoryId:                  int & >0
	installationId:                int & >0
	runnerGroupId:                 int & >=1
	allowedEvents:                 [...("push" | "workflow_dispatch" | "pull_request")]
	allowedRefs:                   [...string]
	trustedRepositoryAcknowledged: true
	publicRepositoryAcknowledged?: bool
	allowAllPullRequests?:         bool
} & ({
	isolatedOnly:                    true
	acceptAllMatchingRepositoryJobs: true
	publicRepositoryAcknowledged:    true
	allowAllPullRequests?:           false
	allowedEvents:                   []
	allowedRefs:                     []
	bridgeWorkflow?:                 ""
	bridgeSha?:                      ""
	bridgeRef?:                      ""
	dispatcherActorId?:              0
} | {
	isolatedOnly?:                    false
	acceptAllMatchingRepositoryJobs?: false
	bridgeWorkflow:                   string & =~"^[A-Za-z0-9_-]+[.]ya?ml$"
	bridgeSha:                        string & =~"^[a-f0-9]{40}$"
	bridgeRef:                        string & =~"^[A-Za-z0-9_/-]+$"
	dispatcherActorId:                int & >0
})
#Configuration:      {accounts: [...#Account], connections: [...#Connection]}
#ConfigurationState: {revision: int & >=1, configuration: #Configuration, updatedAt: string & !=""}
#ControlRecord:      {key: string & !="", accountId: string & !="", bodyJson: string & !="", updatedAt: string & !=""}
#AccountState:       {revision: int & >=1, account?: #Account, connections: [...#Connection], updatedAt: string & !=""}
#RepositorySetupRequest: {
	repository:                    string & =~"^[A-Za-z0-9_.-]+/[A-Za-z0-9_.-]+$"
	repositoryId?:                 int & >=0
	installationId?:               int & >=0
	runnerGroupId?:                int & >=0
	allowedRefs?:                  [...(string & =~"^refs/heads/")]
	trustedRepositoryAcknowledged: true
	publicRepositoryAcknowledged?: bool
	allowAllPullRequests?:         bool
} & ({
	acceptAllMatchingRepositoryJobs: true
	publicRepositoryAcknowledged:    true
	allowAllPullRequests?:           false
	allowedRefs?:                    []
} | {
	acceptAllMatchingRepositoryJobs?: false
})
#ReconcileRequest: {hostRunId: int & >0}
#ControlCredential: {
	accountId:               string & =~"^[A-Za-z0-9_-]{1,80}$"
	installationIds:         [...(int & >0)]
	tokenSha256:             string & =~"^[a-f0-9]{64}$"
	scopes:                  [...("policy:read" | "policy:write" | "repositories:write" | "operations:write" | "observations:write")]
	sessionsIssuedBeforeMs?: int & >=0 & <=9007199254740991
}
#ControlCredentials: {tokens: [#ControlCredential, ...#ControlCredential]}
#Job: {
	id:                int & >0
	runId:             int & >0
	runAttempt:        int & >=1
	repositoryId:      int & >0
	installationId:    int & >0
	repository:        string & !=""
	labels:            [...string]
	action:            "queued" | "in_progress" | "completed"
	runnerName:        string
	isolatedRequired?: bool
	name?:             string
	memoryClass?:      "" | "light" | "standard" | "heavy"
	memoryMb?:         int & >=0
	queueDeadlineAt?:  string
}
#Lease: {
	id:                        string & !=""
	accountId:                 string & !=""
	offerId:                   string & !=""
	provider:                  string & !=""
	jobId:                     int & >=0
	originalRunId:             int & >=0
	runAttempt:                int & >=0
	repositoryId:              int & >=0
	repository:                string
	installationId:            int & >=0
	state:                     "reserved" | "dispatching" | "dispatched" | "claiming" | "running" | "uncertain" | "completed" | "cancelled"
	reservedMinutes:           number & >0
	reservedFreeMinutes:       number & >=0
	reservedPaidMicros:        int & >=0
	runnerName:                string
	createdAt:                 string & !=""
	hostRunId:                 int & >=0
	runnerId:                  int & >=0
	actualJobId:               int & >=0
	billedMinutes:             number & >=0
	paidMicros:                int & >=0
	settledAt:                 string
	priceMicrosPerMinute:      int & >=0
	freeValidUntil:            string
	billedFreeMinutes:         number & >=0
	pipelineId?:               string
	result?:                   #PipelineResult
	pipelineDigest?:           string
	usageCompletedAt?:         string
	sandboxName?:              string
	sandboxSessionId?:         string
	sandboxCommandId?:         string
	sandboxStage?:             "" | "pending" | "creating" | "created" | "registering" | "starting" | "running" | "stopping" | "stopped"
	sandboxPricing?:           #SandboxPricing
	sandboxReservedAllowance?: #SandboxAllowance
	sandboxUsedAllowance?:     #SandboxAllowance
	proxySandboxName?:         string
	proxySandboxSessionId?:    string
	proxySandboxCommandId?:    string
	proxySandboxStage?:        "" | "creating" | "created" | "starting" | "running" | "stopping" | "stopped"
	sandboxStoppedUsage?:      #SandboxMeasuredUsage
	proxyStoppedUsage?:        #SandboxMeasuredUsage
	sandboxStopFromStage?:     "" | "pending" | "created" | "registering" | "starting" | "running"
	runnerDeletionConfirmed?:  bool
	memoryClass?:              "" | "light" | "standard" | "heavy"
	memoryMb?:                 int & >=0
	jobName?:                  string
	dispatchingAt?:            string
	providerAccountId?:        string
	runsOn?:                   string & =~"^[A-Za-z0-9_.-]{1,100}$"
	budgetTenantId?:           string
	budgetId?:                 string
	budgetPeriodId?:           string
	budgetPolicyRevision?:     string
	budgetPolicyDigest?:       string
	queueDeadlineAt?:          string
	usageProvenance?:          "" | "provider-final" | "estimated"
	externalOperationId?:      string
	usageEvidenceRef?:         string
	budgetAdmissionAttempt?:   int & >=0 & <=4294967295
	budgetReleaseEvidenceRef?: string
	if budgetId != _|_ {
		if budgetId != "" {
			budgetTenantId:         string & !=""
			budgetPeriodId:         string & !=""
			budgetPolicyRevision:   string & !=""
			budgetPolicyDigest:     string & !=""
			providerAccountId:      string & !=""
			runsOn:                 string & !=""
			budgetAdmissionAttempt: int & >=1 & <=4294967295
		}
	}
}
#CiEvent:          {type: string & !="", accountId: string, leaseId: string, at: string & !="", detail: string}
#CiRoutingRefusal: {code: string & !="", reason: string & !="", offerId: string}
#Snapshot:         {leases: [...#Lease], events: [...#CiEvent]}
#SequencedCiEvent: {seq: int & >0, event: #CiEvent}
#CiEventPage:      {events?: [...#SequencedCiEvent], cursor?: int & >=0, more?: bool, truncated?: bool}

#Ci: #SandboxMeasuredUsage | #SandboxAllowance | #SandboxPricing | #DesiredCiPolicy | #BudgetSignal | #Offer | #Account | #Connection | #Configuration | #ConfigurationState | #ControlRecord | #AccountState | #RepositorySetupRequest | #ReconcileRequest | #ControlCredential | #ControlCredentials | #Job | #Lease | #CiEvent | #Snapshot | #SequencedCiEvent | #CiEventPage | #PipelineStep | #Pipeline | #PipelineStepResult | #PipelineArtifact | #PipelineResult

#PipelineStep: {id: string & !="", argv: [string & !="", ...string], cwd: string, env: [string & !="__proto__"]: string}
#Pipeline: {
	id:                   string & =~"^[A-Za-z0-9_-]{1,100}$"
	accountId:            string & !=""
	steps:                [#PipelineStep, ...#PipelineStep]
	artifactPaths:        [...string]
	timeoutSeconds:       int & >=1 & <=19800
	requiredCapabilities: [...("commands" | "artifacts" | "cancellation")]
}
#PipelineStepResult: {id: string & !="", exitCode: int & >=0 & <=255, stdout: string, stderr: string}
#PipelineArtifact:   {path: string & !="", data: string, sha256: string & =~"^[a-f0-9]{64}$"}
#PipelineResult: {
	id:        string & !=""
	backend:   string
	status:    "succeeded" | "failed" | "cancelled" | "timed_out" | "uncertain" | "blocked"
	steps:     [...#PipelineStepResult]
	artifacts: [...#PipelineArtifact]
	error:     string
}

#BudgetSignalData: {
	tenantId:          string & !=""
	thresholdFraction: number & >0 & <=1
	thresholdUsd:      number & >=0
	budgetUsd:         number & >=0
	netSpentUsd:       number
	cycle:             int & >=0 & <4294967295
	signalKey:         string & =~"^budget:v2:"
	identity:          #CiBudgetIdentity
	policyDigest:      string & =~"^[a-f0-9]{64}$"
	crossed:           bool
}
#CiBudgetIdentity: {tenantId: string & !="", budgetId: string & !="", periodId: string & !="", policyRevision: string & !=""}
#BudgetSignal: {
	type: "budget.ThresholdCrossed"
	data: #BudgetSignalData & {cycle: >0, thresholdUsd: number, netSpentUsd: >=thresholdUsd, crossed: true}
} | {
	type: "budget.Recovered"
	data: #BudgetSignalData & {cycle: >0, thresholdUsd: number, netSpentUsd: <thresholdUsd, crossed: false}
} | {
	type: "budget.StateReset"
	data: #BudgetSignalData & {
		identity:     #CiBudgetIdentity
		cycle:        0
		netSpentUsd:  0
		policyDigest: string & =~"^[a-f0-9]{64}$"
		budgetUsd:    number
		if budgetUsd == 0 {crossed: true}
		if budgetUsd > 0 {crossed: false}
	}
}

// Desired policy does not contain runtime-owned balances, observations or leases.
#CiProviderScaleSet: {
	name:        string
	namespace:   string
	minRunners?: uint32
	maxRunners?: uint32
}
#CiProviderEngine:      {name: string}
#CiProviderPoolSize:    {cpu?: uint32, memory?: uint32, disk?: uint32}
#CiProviderPoolNetwork: {allow?: [...string]}
#CiProviderPoolBudget: {
	limitMicros?: number, period?: string, maxCreatesPerHour?: uint32
}
#CiProviderWorkerPool: {
	minBoxes?:           uint32
	maxBoxes?:           uint32
	type?:               string
	size?:               #CiProviderPoolSize
	region?:             string
	template?:           string
	idleTtlSeconds?:     uint32
	jobTimeoutSeconds?:  uint32
	labels?:             [...string]
	network?:            #CiProviderPoolNetwork
	budget?:             #CiProviderPoolBudget
	allowAboveFreeTier?: bool
}
#CiPolicyProvider: {
	id:            string & =~"^[A-Za-z0-9_-]{1,80}$"
	kind:          string & =~"^[A-Za-z0-9_-]{1,80}$"
	connectionRef: string & !=""
	runsOn:        string & =~"^[A-Za-z0-9_.-]{1,100}$" & !~"(?i)^hobo$"
	enabled?:      bool
	scaleSet?:     #CiProviderScaleSet
	engine?:       #CiProviderEngine
	pool?:         #CiProviderWorkerPool
	location?:     string
	settings?:     {...}
	if scaleSet != _|_ {engine?: _|_, pool?: _|_}
	if engine != _|_ {pool?: _|_}
}
#CiPolicyPool:      {label: "hobo", os: "linux", architecture: "x64"}
#CiPolicyBudget:    {scope: "ci-account", currency: "USD", limitMicros?: int & >=0 & <=9007199254740991, period: "manual", timeZone: "UTC"}
#CiPolicyThreshold: {fraction: number & >0 & <=1, allow?: [...(string & =~"^[A-Za-z0-9_-]{1,80}$")] & list.UniqueItems()}
#CiPolicyRouting:   {strategy: "min-cost" | "maximize-credits", noEligibleProvider: "queue", unknownAllocation: "zero"}
#DesiredCiPolicy: {
	accountId:    string & =~"^[A-Za-z0-9_-]{1,80}$"
	tenantId:     string & =~"^[A-Za-z0-9_-]{1,80}$"
	pool:         #CiPolicyPool
	providers:    [#CiPolicyProvider, ...#CiPolicyProvider] & list.MaxItems(100)
	_providerIds: [for provider in providers {provider.id}] & list.UniqueItems()
	budget:       #CiPolicyBudget
	routing:      #CiPolicyRouting
	thresholds?:  [...(#CiPolicyThreshold & {allow?: [...or(_providerIds)]})] & list.MaxItems(100)
	if thresholds != _|_ {
		_fractions: [for t in thresholds {t.fraction}] & list.UniqueItems()
		if len(thresholds) > 0 {budgetPolicy: #CommonBudgetPolicyJson}
	}
	let tenant = tenantId
	let routingObjective = routing.strategy
	budgetPolicy?: #CommonBudgetPolicyJson & {
		tenantId:    tenant
		objective:   routingObjective
		workloads:   [...string]
		_includesCi: true & list.Contains(workloads, "ci")
	}
}

// Struct's JSON shape; the canonical @hobo/core parser owns complete shared
// constraint semantics and rejects unknown controls before any admission.
#CommonBudgetPolicyJson: {
	schemaVersion:     "hobo.budget-policy/v1"
	tenantId:          string & !=""
	budgetId:          string & !=""
	periodId:          string & !=""
	revision:          string & !=""
	workloads:         [string & !="", ...string & !=""]
	currency:          "USD"
	limitMicros:       int & >=0 & <=9007199254740991
	objective:         "min-cost" | "maximize-credits"
	enforcement:       "strict" | "conservative"
	periodKind:        "manual" | "fixed-window"
	periodStartsAtMs?: int & >=0
	periodEndsAtMs?:   int & >=0
	if periodKind == "fixed-window" {periodStartsAtMs: int & >=0, periodEndsAtMs: int & >periodStartsAtMs}
	if periodKind == "manual" {periodStartsAtMs?: _|_, periodEndsAtMs?: _|_}
	constraints?: [...{key: string & !="", workload: string & !="", unit: string & !="", maximum: int & >=0 & <=9007199254740991, target?: string}]
}
