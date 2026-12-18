package registries

#OciReference: {
	registry:   string & =~"^[A-Za-z0-9.-]+(:[0-9]{1,5})?$"
	repository: string & =~"^[a-z0-9]+([._-][a-z0-9]+)*(/[a-z0-9]+([._-][a-z0-9]+)*)*$"
	tag:        "" | (string & =~"^[A-Za-z0-9_][A-Za-z0-9_.-]{0,127}$")
	digest:     "" | (string & =~"^sha256:[0-9a-f]{64}$")
}
