package runner

#HostedRunnerAllowance: {
	provider:               "blacksmith" | "depot"
	runs_on:                string & !=""
	remaining_base_minutes: number & >=0
}
