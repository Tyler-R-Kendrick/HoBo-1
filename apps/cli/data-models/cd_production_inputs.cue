package hobo

#CdPrivateOrigin: {
	origin:     string
	addresses!: [...string]
}

#CdInputPath: =~"^[A-Za-z0-9_.-][A-Za-z0-9_./+-]{0,254}$"

#CdHttpsInput: {
	privateOrigins?: [...#CdPrivateOrigin]
	kind!:           "https"
	url:             =~"^https://[a-z0-9.-]+(:[1-9][0-9]{0,4})?/[A-Za-z0-9._~/%+-]+$"
}

#CdRegistryAccess: {
	credentialRef: =~"^owner://HOBO_CD_SOURCE_[A-Z0-9_]{1,49}$"
	username?:     =~"^[A-Za-z0-9_.@+-]{1,128}$"
}

#CdRegistryBase: =~"^https://[a-z0-9.-]+(:[1-9][0-9]{0,4})?(/[A-Za-z0-9_.~-]+)*$"

#CdSourceInstallation: {
	repositoryId:   =~"^[1-9][0-9]{0,15}$"
	installationId: int & >0 & <=9007199254740991
}

#CdNpmInput: {
	privateOrigins?: [...#CdPrivateOrigin]
	registry?:       #CdRegistryBase
	access?:         #CdRegistryAccess
	kind!:           "npm"
	name:            =~"^(@[a-z0-9._-]+/)?[a-z0-9][a-z0-9._-]*$"
	version:         =~"^[0-9]+[.][0-9]+[.][0-9]+(-[a-zA-Z0-9.-]+)?$"
}

#CdOciInput: {
	privateOrigins?: [...#CdPrivateOrigin]
	registry?:       =~"^https://[a-z0-9.-]+(:[1-9][0-9]{0,4})?$"
	tokenRealm?:     #CdRegistryBase
	access?:         #CdRegistryAccess
	kind!:           "oci"
	repository:      =~"^[a-z0-9][a-z0-9._-]*(/[a-z0-9][a-z0-9._-]*)*$"
	manifest:        =~"^sha256:[a-f0-9]{64}$"
	artifactType:    =~"^application/[A-Za-z0-9.+_-]+$"
}

#CdSignedInput: {
	key:        #CdTopologyName
	path:       #CdInputPath
	encoding:   "raw" | "archive"
	size:       int & >0 & <=268435456
	mediaType:  =~"^[A-Za-z0-9.+_-]+/[A-Za-z0-9.+_-]+$"
	bundleJson: string
	input:      #CdHttpsInput | #CdNpmInput | #CdOciInput | #CdGitInput | #CdGithubInput | #CdBucketInput | #CdJournalInput
}

#CdInputCandidate: {
	source:          #CdTopologyName
	destination:     #CdTopologyName
	releaseJson:     string
	runId:           #CdInputPath
	attempt:         int & >0
	declarationPath: #CdInputPath
	outputs!:        [...#CdSignedInput]
}

#CdProductionInputs: {
	v!:              1
	tenant:          #CdTopologyName
	residency:       #CdTopologyName
	copyAllowed!:    true
	mode!:           "mirror"
	trustedRootJson: string
	repository:      =~"^https://github.com/[a-zA-Z0-9_.-]+/[a-zA-Z0-9_.-]+$"
	workflow:        =~"^[.]github/workflows/[A-Za-z0-9_.-]+[.]ya?ml$"
	ref:             =~"^refs/(heads|tags)/[A-Za-z0-9_./+-]+$"
	builderId:       =~"^https://[A-Za-z0-9_./+-]+$"
	maxAgeMs:        int & >=1000 & <=604800000
	candidates!:     [...#CdInputCandidate]
}

#CdGitInput: {
	privateOrigins?: [...#CdPrivateOrigin]
	access?:         #CdRegistryAccess
	githubApp?:      #CdSourceInstallation
	kind!:           "git"
	repository:      =~"^https://[a-z0-9.-]+(:[1-9][0-9]{0,4})?(/[A-Za-z0-9_.~+-]+)+[.]git$"
	commit:          =~"^[a-f0-9]{40}([a-f0-9]{24})?$"
	branch:          #CdInputPath
	path:            #CdInputPath
	url:             =~"^https://[a-z0-9.-]+(:[1-9][0-9]{0,4})?/[A-Za-z0-9._~/%+-]+$"
}

#CdGithubInput: {
	kind!:          "github"
	repositoryId:   =~"^[1-9][0-9]{0,15}$"
	installationId: int & >0 & <=9007199254740991
	tag:            #CdInputPath
	releaseId:      =~"^[1-9][0-9]{0,15}$"
	assetId:        =~"^[1-9][0-9]{0,15}$"
	name:           =~"^[A-Za-z0-9_][A-Za-z0-9_.+-]{0,254}$"
}

#CdBucketInput: {
	kind!:         "s3"
	bucket:        =~"^[a-z0-9][a-z0-9.-]{1,61}[a-z0-9]$"
	region:        =~"^[a-z]{2}(-[a-z]+)+-[0-9]+$"
	account:       =~"^[0-9]{12}$"
	prefix:        #CdInputPath
	credentialRef: =~"^owner://HOBO_CD_SOURCE_[A-Z0-9_]{1,49}$"
	key:           #CdInputPath
	versionId:     =~"^[A-Za-z0-9+/_.=-]{1,255}$"
}

#CdJournalInput: {
	pipelineId: #CdInputPath
	kind!:      "ci"
}
