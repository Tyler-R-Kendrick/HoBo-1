package data_models

#WorkerRelease: {
	version:          string & =~"^[0-9]{1,6}\\.[0-9]{1,6}\\.[0-9]{1,6}$"
	revision:         string & =~"^([a-f0-9]{40}|[a-f0-9]{64})$"
	platform:         "linux" | "darwin" | "win32"
	arch:             "x64" | "arm64"
	nodeMajor:        22 | 24 | 26
	stateVersion:     1
	artifactDigest:   string & =~"^[a-f0-9]{64}$"
	inventoryDigest:  string & =~"^[a-f0-9]{64}$"
	provenanceDigest: string & =~"^[a-f0-9]{64}$"
}

#WorkerRecoveryPoint: {
	tenant:         string & =~"^[a-zA-Z0-9_-]{1,128}$"
	worker:         string & =~"^[a-zA-Z0-9_-]{1,128}$"
	epoch:          int & >=1 & <=4294967295
	capturedAt:     int & >0 & <=9007199254740991
	snapshotDigest: string & =~"^[a-f0-9]{64}$"
}

#WorkerComponent: {
	name:    string & =~"^(@[a-z0-9][a-z0-9._-]{0,62}/)?[a-z0-9][a-z0-9._-]{0,149}$"
	version: string & =~"^[0-9]{1,12}[.][0-9]{1,12}[.][0-9]{1,12}(-[a-zA-Z0-9.-]{1,64})?([+][a-zA-Z0-9.-]{1,64})?$"
	license: string & =~"^[A-Za-z0-9(][A-Za-z0-9.+() -]{0,253}[A-Za-z0-9+)]$"
	digest:  string & =~"^[a-f0-9]{64}$"
}

#WorkerInventory: {
	components: [#WorkerComponent, ...#WorkerComponent]
}

#WorkerProvenance: {
	builder:         string & =~"^[a-zA-Z0-9][a-zA-Z0-9._-]{0,127}$"
	recipeDigest:    string & =~"^[a-f0-9]{64}$"
	lockDigest:      string & =~"^[a-f0-9]{64}$"
	revision:        string & =~"^([a-f0-9]{40}|[a-f0-9]{64})$"
	artifactDigest:  string & =~"^[a-f0-9]{64}$"
	inventoryDigest: string & =~"^[a-f0-9]{64}$"
}
