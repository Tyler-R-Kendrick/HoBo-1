package data_models

import "list"

#AgentDefinition: {
	role:         string & =~"^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,191}$"
	version:      string & =~"^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,191}$"
	profile:      "reasoning" | "investigation" | "operation"
	capabilities: [...string & =~"^[a-z][a-z0-9._-]{0,63}$"] & list.MaxItems(32)
}

#AgentTask: {
	tenant:      string & =~"^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,191}$"
	principal:   string & =~"^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,191}$"
	owner:       string & =~"^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,191}$"
	trigger:     string & =~"^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,191}$"
	role:        string & =~"^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,191}$"
	version:     string & =~"^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,191}$"
	target:      string & =~"^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,191}$"
	revision:    string & =~"^([a-f0-9]{40}|[a-f0-9]{64})$"
	policy:      string & =~"^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,191}$"
	context:     string & =~"^[a-f0-9]{64}$"
	deadline:    int & >0 & <=9007199254740991
	maxAttempts: int & <4294967296 & >=1
	maxTokens:   int & <4294967296 & >=1
}

#AgentEvidence: {
	tenant:     string & =~"^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,191}$"
	target:     string & =~"^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,191}$"
	revision:   string & =~"^([a-f0-9]{40}|[a-f0-9]{64})$"
	digest:     string & =~"^[a-f0-9]{64}$"
	source:     string & =~"^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,191}$"
	capturedAt: int & >0 & <=9007199254740991
}

#AgentProposal: {
	taskDigest:     string & =~"^[a-f0-9]{64}$"
	action:         string & =~"^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,191}$"
	target:         string & =~"^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,191}$"
	revision:       string & =~"^([a-f0-9]{40}|[a-f0-9]{64})$"
	policy:         string & =~"^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,191}$"
	evidenceDigest: string & =~"^[a-f0-9]{64}$"
	expiresAt:      int & >0 & <=9007199254740991
	intentDigest:   string & =~"^[a-f0-9]{64}$"
	reversal:       string & =~"^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,191}$"
}

#AgentDecision: {
	proposalDigest: string & =~"^[a-f0-9]{64}$"
	principal:      string & =~"^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,191}$"
	policy:         string & =~"^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,191}$"
	decision:       "approve" | "deny"
	expiresAt:      int & >0 & <=9007199254740991
}

#AgentReceipt: {
	proposalDigest:  string & =~"^[a-f0-9]{64}$"
	operationDigest: string & =~"^[a-f0-9]{64}$"
	receiptDigest:   string & =~"^[a-f0-9]{64}$"
	recordedAt:      int & >0 & <=9007199254740991
}

#AgentAttempt: {
	taskDigest:   string & =~"^[a-f0-9]{64}$"
	attempt:      int & <4294967296 & >=1
	epoch:        int & <4294967296 & >=1
	adapter:      string & =~"^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,191}$"
	model:        string & =~"^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,191}$"
	inputTokens:  int & <4294967296 & >=0
	outputTokens: int & <4294967296 & >=0
}

#AgentCheckpoint: {
	taskDigest:  string & =~"^[a-f0-9]{64}$"
	epoch:       int & <4294967296 & >=1
	sequence:    int & <4294967296 & >=1
	state:       "queued" | "authorizing" | "waiting" | "ready" | "running" | "proposed" | "executing" | "verifying" | "completed" | "denied" | "suspended" | "cancelled" | "expired" | "failed" | "superseded"
	eventDigest: string & =~"^[a-f0-9]{64}$"
}

#AgentOperation: {
	state:           "reserved" | "reconciling" | "confirmed"
	operationDigest: string & =~"^[a-f0-9]{64}$"
	taskDigest:      string & =~"^[a-f0-9]{64}$"
	proposalDigest:  string & =~"^[a-f0-9]{64}$"
	evidenceDigest:  string & =~"^[a-f0-9]{64}$"
	decisionDigest:  string & =~"^[a-f0-9]{64}$"
	policy:          string & =~"^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,191}$"
	epoch:           int & <4294967296 & >=1
	leaseUntil:      int & >0 & <=9007199254740991
	receiptDigest?:  string & =~"^[a-f0-9]{64}$"
}

#AgentCapacity: {
	attempts:     int & >=0 & <=4294967295
	tokens:       int & >=0 & <=4294967295
	contextBytes: int & >=0 & <=4294967295
	toolCalls:    int & >=0 & <=4294967295
	durationMs:   int & >=0 & <=9007199254740991
	spendMicros:  int & >=0 & <=9007199254740991
	concurrent:   int & >=0 & <=4294967295
}
#AgentRoute: {
	provider: string & =~"^[a-z][a-z0-9._-]{0,63}$"
	billing:  "subscription" | "metered"
}

#AgentDelivery: {
	version:    "v1"
	taskDigest: string & =~"^[a-f0-9]{64}$"
	worker:     string & =~"^[a-zA-Z0-9][a-zA-Z0-9._:/@-]{0,191}$"
	epoch:      int & >=1 & <=4294967295
	leaseUntil: int & >0 & <=9007199254740991
}
