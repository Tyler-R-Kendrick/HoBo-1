package ghactions

import "list"

#InstalledOffer: {
	providerAccountId: string & !=""
	runsOn:            string & =~"^[A-Za-z0-9_.-]{1,100}$"
	provider:          "github" | "blacksmith" | "depot" | "warpbuild" | "kubernetes" | "hobo-box-worker" | "local" | "dagger" | "cloudflare" | "vercel" | "azure-devops" | "agent37"
	backend?:          "" | "gh-actions" | "dagger" | "cf" | "sandbox" | "ado" | "isolated-container"
	if backend != _|_ {
		if backend == "ado" {provider: "azure-devops"}
		if backend == "sandbox" {provider: "vercel"}
		if backend == "isolated-container" {
			provider:             "hobo-box-worker" | "kubernetes"
			freeMinutes:          0
			priceMicrosPerMinute: 0
			runsOn:               "hobo-isolated-worker"
		}
	}
	if provider == "azure-devops" {backend: "ado"}
	if provider == "agent37" {backend: "gh-actions"}
	if provider == "local" {
		backend:              "gh-actions"
		runsOn:               "hobo-local-host"
		concurrency:          1
		freeMinutes:          0
		priceMicrosPerMinute: 0
	}
	...
}

#InstalledProvider: {
	kind:          "github" | "blacksmith" | "depot" | "warpbuild" | "kubernetes" | "hobo-box-worker" | "local" | "vercel" | "azure-devops" | "dagger" | "cloudflare" | "agent37"
	connectionRef: string & !=""
	runsOn:        string & =~"^[A-Za-z0-9_.-]{1,100}$"
	enabled?:      bool
	scaleSet?:     #CiPolicyKubernetesScaleSet
	engine?:       #CiPolicyDaggerEngine
	pool?:         #CiPolicyAgent37Pool
	location?:     "vercel" | "local" | "remote"
	if kind == "local" {runsOn: "hobo-local-host"}
	if kind == "github" {runsOn: !="ubuntu-latest"}
	if scaleSet != _|_ {kind: "kubernetes", engine?: _|_, pool?: _|_}
	if engine != _|_ {kind: "kubernetes", pool?: _|_}
	if kind == "agent37" {pool: #CiPolicyAgent37Pool}
	if kind != "agent37" {pool?: _|_}
	if kind == "vercel" {location: "vercel" | "local" | "remote"}
	if kind != "vercel" {location?: _|_}
	...
}
#CiPolicyAgent37Size: {
	disk: int & >=1 & <=1024
} & ({cpu: 2, memory: 4} | {cpu: 4, memory: 8} | {cpu: 4, memory: 16} | {cpu: 4, memory: 32} | {cpu: 8, memory: 64})
#CiPolicyAgent37NetworkHostname: string & =~"^.{1,253}$" & =~"^([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.)+[a-z]{2,63}$"
#CiPolicyAgent37NetworkWildcard: string & =~"^\\*\\..{1,251}$" & =~"^\\*\\.([a-z0-9]([a-z0-9-]{0,61}[a-z0-9])?\\.){2,}[a-z]{2,63}$" & !~"^\\*\\.[^.]+\\.[a-z]{2}\\.[a-z]{2}$"
#CiPolicyAgent37NetworkName:     #CiPolicyAgent37NetworkHostname | #CiPolicyAgent37NetworkWildcard
#CiPolicyAgent37Network:         {allow: [...#CiPolicyAgent37NetworkName] & list.MinItems(1) & list.MaxItems(100) & list.UniqueItems()}
#CiPolicyAgent37Budget:          {limitMicros: int & >=0 & <=9007199254740991, period: "month", maxCreatesPerHour: int & >=1 & <=10000}
#CiPolicyAgent37Pool: {
	minBoxes:           int & >=0 & <=1000
	maxBoxes:           int & >0 & >=minBoxes & <=1000
	type:               "default" | "vm" | "performance"
	size:               #CiPolicyAgent37Size
	region:             "us" | "eu" | "ap-south"
	template:           string & =~"^[A-Za-z0-9][A-Za-z0-9_.-]{0,127}@[1-9][0-9]{0,19}$"
	idleTtlSeconds:     int & >=60 & <=3600
	jobTimeoutSeconds:  int & >=1 & <=19800
	labels:             [...(string & =~"^[A-Za-z0-9_.-]{1,100}$" & !~"(?i)^hobo$")] & list.MinItems(1) & list.MaxItems(16) & list.UniqueItems()
	network:            #CiPolicyAgent37Network
	budget:             #CiPolicyAgent37Budget
	allowAboveFreeTier: bool | *false
	if region != "us" {type: "vm" | "performance"}
	if type == "default" {region: "us", size: {cpu: 2 | 4}}
	if allowAboveFreeTier == false {
		if size.memory == 4 {maxBoxes: <=8}
		if size.memory == 8 {maxBoxes: <=4}
		if size.memory == 16 {maxBoxes: <=2}
		if size.memory == 32 {maxBoxes: <=1}
		if size.memory == 64 {maxBoxes: <=0}
	}
}
#CiPolicyKubernetesScaleSet: {
	name:        string & =~"^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$"
	minRunners?: int & >=0 & <=1000
	maxRunners:  int & >=1 & <=1000
	namespace:   string & =~"^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$"
	if minRunners != _|_ {maxRunners: >=minRunners}
}
#CiPolicyDaggerEngine: {name: string & =~"^[a-z0-9]([-a-z0-9]{0,61}[a-z0-9])?$"}

#HostedRunnerProvider: "blacksmith" | "depot" | "namespace" | "warpbuild" | "ubicloud" | "boat" | "runs-on"
#RunnerStepKey:        "fleet" | "machine" | "github" | #HostedRunnerProvider
#RunnerOrderStep:      {key: "fleet" | "machine"} | {key: "github", minutesLimitPercent?: int & >=1 & <=100} | {key: #HostedRunnerProvider, spendLimitUsd?: int & >=1 & <=100000}
#CiProviderRules: *#Onboarding | #InstalledOffer & {accounts?: _|_, providers?: _|_, steps?: _|_, ...} | {
	provider?:  _|_
	providers?: _|_
	steps?:     _|_
	accounts:   [...{offers: [...#InstalledOffer], ...}]
	...
} | {
	provider?: _|_
	accounts?: _|_
	steps?:    _|_
	providers: [#InstalledProvider, ...#InstalledProvider]
	...
} | {
	provider?:  _|_
	accounts?:  _|_
	providers?: _|_
	steps:      [#RunnerOrderStep, ...#RunnerOrderStep]
	...
}
