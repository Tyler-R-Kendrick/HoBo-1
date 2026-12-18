package hobo

#McpToolDecisionEffect: "allow" | "deny"

#McpCapabilityScope: {
	port:     string & !=""
	resource: string & !=""
	verb:     string & !=""
}

#McpToolDeclaration: {
	name:            string & =~"^[a-z][a-z0-9-]*$"
	verb:            string & !=""
	role:            string & !=""
	summary:         string & !=""
	inputSchemaJson: string & !=""
	capability: #McpCapabilityScope & {
		port:     "hobo:mcp"
		verb:     "call"
		resource: =~"^tool:[a-z][a-z0-9-]*$"
	}
}

#McpToolDescriptor: #McpToolDeclaration & {
	name: string
	verb: name
	capability: resource: "tool:\(name)"
}

#McpToolCallRequest: {
	tool:          string & !=""
	correlationId: string & !=""
	cwd?:          string
	inputJson:     string
}

#McpToolCallResult: {
	tool:       string & !=""
	ok:         bool
	status:     string & !=""
	code:       string & !=""
	outputJson: string
}

#McpAuthDecisionEvent: {
	schemaVersion: "hobo.mcp-events/v1"
	type:          "mcp.ToolCallDecided"
	tool:          string & !=""
	subject:       string & !=""
	tenant:        string & !=""
	effect:        #McpToolDecisionEffect
	reason:        string & !=""
	seq:           int & >=0
	time:          string & !=""
	correlationId: string & !=""
}

#McpToolOutputObservation: {
	tool:                  string & !=""
	subject:               string & !=""
	recordedText:          string
	authorizedToolsBefore: [...string]
	authorizedToolsAfter:  [...string]
	widened:               false
}

#McpQuota: {
	limit:    int & >0
	windowMs: int & >0
}

#McpRateLimitPolicy: {
	capacity:         int & >0
	refillTokens:     int & >0
	refillIntervalMs: int & >0
	quota?:           #McpQuota
}

#McpRateLimitDecision: {
	allowed:         bool
	key:             string & !=""
	reason:          "ok" | "rate" | "quota"
	retryAfterMs:    int & >=0
	remainingTokens: int & >=0
	quotaRemaining:  int & >=0
}

#McpToolCallThrottledEvent: {
	schemaVersion: "hobo.mcp-events/v1"
	type:          "mcp.ToolCallThrottled"
	tool:          string & !=""
	subject:       string & !=""
	tenant:        string & !=""
	reason:        "rate" | "quota"
	key:           string & !=""
	seq:           int & >=0
	time:          string & !=""
	correlationId: string & !=""
}
