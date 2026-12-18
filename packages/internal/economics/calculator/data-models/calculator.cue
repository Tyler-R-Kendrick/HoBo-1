package data_models

#Amount:     string & =~"^(0|[1-9][0-9]{0,59})(\\.[0-9]{1,36})?$"
#Name:       string & !=""
#MeterUsage: {dimension: #Name, unit: #Name, quantity: #Amount}
#RateBand:   {from: #Amount, price: #Amount, flat: #Amount}
#MeterRate: {
	dimension:   #Name
	unit:        #Name
	mode:        "graduated" | "volume" | "package"
	baseline:    #Amount
	per:         #Amount
	bands:       [#RateBand, ...#RateBand]
	settlement:  #Name
	adjustments: [...#Adjustment]
}
#Adjustment: {
	factor:     #Amount
	deduction:  #Amount
	minimum:    #Amount
	maximum?:   #Amount
	dimension?: #Name
	threshold?: #Amount
	starts?:    uint32
	expires?:   uint32
}
#Grant:         {asset: #Name, amount: #Amount, starts?: uint32, expires?: uint32}
#PurchaseStage: {after: uint32, discountBps: uint32 & <=10000, rewards: [#Grant, ...#Grant]}
#Bundle: {
	id:        #Name
	price:     #Amount
	purchased: uint32
	limit:     uint32
	stages:    [#PurchaseStage, ...#PurchaseStage]
	starts?:   uint32
	expires?:  uint32
}
#ProviderOffer: {
	id:          #Name
	currency:    string & =~"^[A-Z]{3}$"
	fixed:       #Amount
	rates:       [#MeterRate, ...#MeterRate]
	balances:    [...#Grant]
	bundles:     [...#Bundle]
	reserves:    [...#Grant]
	adjustments: [...#Adjustment]
}
#ComparisonRequest: {
	usage:   [#MeterUsage, ...#MeterUsage]
	offers:  [#ProviderOffer, ...#ProviderOffer]
	at:      uint32
	budget?: #Amount
}

#MarketSample: {
	name:        #Name
	value:       #Amount
	key?:        #Name
	multiplier?: #Amount
}
#MarketFrame: {
	at:      uint32
	samples: [...#MarketSample]
	signal?: #Name
}
#MarketScenario: {
	id:             #Name
	probabilityBps: int & >=1 & <=10000
	frames:         [#MarketFrame, ...#MarketFrame]
}
#Measurement: {
	id:             #Name
	source:         #Name
	aggregation:    "sum" | "peak" | "unique" | "count" | "percentile" | "latest"
	seconds?:       uint32 & >0
	percentileBps?: int & >=1 & <=10000
	multiple?:      #Amount
	rounding?:      "ceil" | "floor" | "half-up"
}
#Predicate: {
	left:     #Name
	relation: "lt" | "le" | "eq" | "ne" | "ge" | "gt"
	right:    #Name
}
#Valuation: {
	quantity:  #Name
	price?:    #Name
	per?:      #Name
	deduct?:   #Name
	maximum?:  #Name
	minimum?:  #Name
	tariff?:   #Name
	baseline?: #Name
	multiple?: #Amount
	rounding?: "ceil" | "floor" | "half-up"
}
#Posting: {
	kind:      "charge" | "refund" | "credit" | "debit" | "set"
	account:   #Name
	value:     #Valuation
	lifetime?: uint32 & >0
	exchange?: #Name
	currency?: string & =~"^[A-Z]{3}$"
}
#CommercialRule: {
	id:             #Name
	conditions:     [...#Predicate]
	postings:       [...#Posting]
	starts?:        uint32
	expires?:       uint32
	limit?:         uint32 & >0
	repeat?:        uint32 & >0 & <=10000
	cycleSeconds?:  uint32 & >0
	activeSeconds?: uint32 & >0
}
#Decision: {
	mode:  "all" | "one" | "optional"
	rules: [#CommercialRule, ...#CommercialRule]
}
#CommercialPlan: {
	id:           #Name
	balances:     [...#Grant]
	decisions:    [#Decision, ...#Decision]
	requirements: [...#Predicate]
	tariffs:      [...#MeterRate]
	closing:      [...#Predicate]
}
#CommercialRequest: {
	currency:       string & =~"^[A-Z]{3}$"
	measurements:   [...#Measurement]
	scenarios:      [#MarketScenario, ...#MarketScenario]
	plans:          [#CommercialPlan, ...#CommercialPlan]
	objective:      "expected" | "worst" | "percentile" | "tail" | "breach" | "unit"
	limit:          uint32 & >0 & <=1000000
	budget?:        #Amount
	breachBps?:     int & >=0 & <=10000
	confidenceBps?: int & >=1 & <10000
	outcome?:       #Name
}

#PlacementTerms: {
	id:             #Name
	choice:         "stay" | "move" | "pause"
	region:         #Name
	currency:       string & =~"^[A-Z]{3}$"
	payer:          #Name
	source:         #Name
	quotedDay:      uint32
	validUntilDay:  uint32
	account:        #Name
	features:       [...#Name]
	privateNetwork: bool
	maxServices:    uint32
	maxCpuMilli:    uint32
	maxMemoryMib:   uint32
	serviceDay?:    #Amount
	diskGibDay?:    #Amount
	backupGibDay?:  #Amount
	egressGib?:     #Amount
	buildMinute?:   #Amount
	transferGib?:   #Amount
	overlap?:       #Amount
	credit?:        #Grant & {expires: uint32}
}
#PlacementModel: {
	kind:           "local" | "user-managed-subscription" | "metered"
	source?:        #Name
	currency?:      string & =~"^[A-Z]{3}$"
	quotedDay?:     uint32
	validUntilDay?: uint32
	tokensPerDay?:  #Amount
	pricePerToken?: #Amount
}

#PlacementComparison: {
	startDay:            uint32
	workload:            #Name
	region:              #Name
	currency:            string & =~"^[A-Z]{3}$"
	minorDigits:         uint32 & <=4
	accounts:            [...#Name]
	requiredFeatures:    [...#Name]
	needsPrivateNetwork: bool
	services:            uint32 & >0
	cpuMilliPerService:  uint32 & >0
	memoryMibPerService: uint32 & >0
	retainedGib:         #Amount
	backupGib:           #Amount
	dailyEgressGib:      #Amount
	dailyBuildMinutes:   #Amount
	migrationGib:        #Amount
	terms:               [#PlacementTerms, ...#PlacementTerms]
	model?:              #PlacementModel
	maxFirstMonthCost?:  #Amount
}
