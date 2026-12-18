package mcp_observations

import "list"

#ObservationRow: {
	seq:          int & >=1 & <=9007199254740991
	observedAtMs: int & >=0 & <=9007199254740991
	evidence:     string & =~"^[a-f0-9]{64}$"
	state:        "healthy" | "unhealthy" | "unknown" | "pending" | "denied" | "allowed" | "resolved" | "failed" | "running"
	agentPhase?:  "queued" | "authorizing" | "waiting" | "ready" | "running" | "proposed" | "executing" | "verifying" | "completed" | "denied" | "suspended" | "cancelled" | "expired" | "failed" | "superseded"
	amount?:      number & >=0 & <=9007199254740991
	baseline?:    number & >=0 & <=9007199254740991
	unit?:        "1" | "s" | "ms" | "requests" | "bytes"
	severity?:    "info" | "warn" | "error"
	traceRef?:    string & =~"^[a-f0-9]{64}$"
	spanRef?:     string & =~"^[a-f0-9]{64}$"
	parentRef?:   string & =~"^[a-f0-9]{64}$"
	revisionRef?: string & =~"^[a-f0-9]{64}$"
	baselineRef?: string & =~"^[a-f0-9]{64}$"
	metric?:      "errors" | "latency" | "saturation" | "dependency" | "business" | "health" | "network" | "capacity" | "routing" | "deployment" | "reconciliation"
	serviceRef?:  string & =~"^[a-f0-9]{64}$"
}
#ObservationBatch: {
	rows: [...#ObservationRow] & list.MaxItems(25)
	more: bool
}
#ObservationCursor: string & =~"^[1-9][0-9]{0,15}\\.[1-9][0-9]{0,15}\\.[A-Za-z0-9_-]{43}$"
#ObservationQuery: {
	args?: [...#ObservationCursor] & list.MaxItems(1)
}
#ObservationSource: "governance-policies" | "governance-evaluate" | "governance-denials" | "governance-approvals" | "governance-violations" | "governance-health" | "governance-drift" | "governance-budget" | "governance-audit" | "monitoring-health" | "monitoring-incidents" | "monitoring-releases" | "monitoring-application" | "monitoring-provider" | "monitoring-slo" | "monitoring-metrics" | "monitoring-compare" | "monitoring-alerts" | "monitoring-traces" | "monitoring-trace-detail" | "monitoring-logs" | "monitoring-dependencies" | "agent-activity" | "agent-usage" | "agent-deliveries"
#ObservationPage: {
	schemaVersion: "hobo.observations/v1"
	source:        #ObservationSource
	rows:          [...#ObservationRow] & list.MaxItems(25)
	complete:      bool
	cursor?:       #ObservationCursor
}
