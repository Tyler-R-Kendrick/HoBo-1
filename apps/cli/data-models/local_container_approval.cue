package localcontainers

#LocalContainerAsset: {
	path!:   string
	sha256!: =~"^[a-f0-9]{64}$"
}

#LocalContainerApproval: {
	schemaVersion!: "hobo.local-containers/v1"
	projectDir!:    string
	composeSha256!: =~"^[a-f0-9]{64}$"
	images!:        {[=~"^[a-z][a-z0-9-]{0,62}$"]: =~"^sha256:[a-f0-9]{64}$"}
	assets!:        {[=~"^[A-Z][A-Z0-9_]{0,63}$"]: #LocalContainerAsset}
	files!:         {[string]: =~"^[a-f0-9]{64}$"}
	socketService?: =~"^[a-z][a-z0-9-]{0,62}$"
	secrets!:       {[=~"^[A-Z][A-Z0-9_]{0,63}$"]: "hex" | "base64"}
}
