package apploader

#ProjectRoot:    "." | (string & =~"^[A-Za-z0-9_@][A-Za-z0-9_@.-]*(/[A-Za-z0-9_@][A-Za-z0-9_@.-]*)*$")
#ProjectKind:    "static" | "node" | "python" | "go" | "docker" | "image" | "bindle"
#ImageReference: string & =~"^[a-z0-9]+([._-][a-z0-9]+)*(:[0-9]{1,5})?(/[a-z0-9]+([._-][a-z0-9]+)*)+@sha256:[0-9a-f]{64}$"
#ImportSettings: {
	kind?:    #ProjectKind
	port?:    int & >=1 & <=65535
	output?:  #ProjectRoot
	manager?: "npm" | "pnpm" | "yarn" | "bun"
}
#ProjectImport: {
	schema!:       "hobo.import/v1"
	root:          #ProjectRoot
	defaults!:     #ImportSettings
	staging?:      #ImportSettings
	production?:   #ImportSettings
	sourceDigest?: string & =~"^sha256:[0-9a-f]{64}$"
}
#InspectionRequest: {
	root?:        #ProjectRoot
	image?:       #ImageReference
	environment?: "staging" | "production"
	settings?:    #ImportSettings
}
