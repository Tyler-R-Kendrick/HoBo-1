package data_models

#ExternalEnvironment: {
	reachable:   bool
	claimDigest: string & =~"^sha256:[a-f0-9]{64}$"
}
