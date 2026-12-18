package hobo

#CdVercelRevision: {
	teamId:               =~"^team_[a-zA-Z0-9]{1,128}$"
	projectId:            =~"^prj_[a-zA-Z0-9_-]{1,128}$"
	deploymentId:         =~"^dpl_[a-zA-Z0-9_-]{1,128}$"
	sha:                  =~"^[0-9a-f]{40}$"
	previousDeploymentId: "none" | =~"^dpl_[a-zA-Z0-9_-]{1,128}$"
}
