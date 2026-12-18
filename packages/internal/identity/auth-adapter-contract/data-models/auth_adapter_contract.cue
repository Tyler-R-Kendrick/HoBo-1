package authadapter

#AuthAdapterDescriptorRecord: {
	contract:              "hobo.auth-adapter/v1"
	id:                    string & !="" & !~"^\\s|\\s$"
	displayName:           string
	hosting:               "hosted" | "self-hosted"
	requiredPorts:         [...string]
	claimsMappingVersion:  string
	supportsOrganizations: bool
}
