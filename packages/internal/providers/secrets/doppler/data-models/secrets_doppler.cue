package secrets_doppler

#DopplerSecretsOptionsRecord: {
	project: string & !=""
	stage_config_map?: [=~"^[a-z0-9][-_a-z0-9]*$"]: string & !=""
}
