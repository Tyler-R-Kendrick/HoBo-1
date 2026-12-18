package runners_boat

#BoatGoldenSnapshotSpecRecord: {
	id:             string & !=""
	name:           string & !=""
	setup_commands: [...string]
	cwd?:           string & !=""
	size?:          "small" | "default" | "large" | "xlarge"
}

#BoatForkSandboxSpecRecord: {
	id:                 string & !=""
	name:               string & !=""
	no_env?:            bool
	auto_stop_seconds?: int & >0
}
