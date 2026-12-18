package provider_vercel

#VercelProductionSelection: {
	teamId:               =~"^team_[a-zA-Z0-9_-]{1,128}$"
	projectId:            =~"^prj_[a-zA-Z0-9_-]{1,128}$"
	deploymentId:         =~"^dpl_[a-zA-Z0-9_-]{1,128}$"
	previousDeploymentId: "none" | =~"^dpl_[a-zA-Z0-9_-]{1,128}$"
	domains:              [=~"^[a-z0-9][a-z0-9.-]{0,251}[a-z0-9]$", ...=~"^[a-z0-9][a-z0-9.-]{0,251}[a-z0-9]$"]
}

#VercelProductionObservation: {
	selection:               #VercelProductionSelection
	currentDeploymentId:     "none" | =~"^dpl_[a-zA-Z0-9_-]{1,128}$"
	readyState:              "READY"
	readySubstate:           "STAGED" | "PROMOTED"
	autoAssignCustomDomains: false
	domainsConfirmed:        bool
	jobStatus:               "none" | "pending" | "in-progress" | "succeeded" | "failed" | "skipped"
	requestedAt?:            #EpochMillis
	status:                  "eligible" | "pending" | "serving" | "uncertain"
}
