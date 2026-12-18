package cloud

#HostingFinancialName: =~#"[^[:space:]\p{Z}\x{FEFF}]"#
#HostingMoney:         int & >=0 & <=9007199254740991
#HostingBudgetSnapshot: {
	budgetId:              #HostingFinancialName
	tenantId:              #HostingFinancialName
	scopeId:               #HostingFinancialName
	periodId:              #HostingFinancialName
	policyRevision:        #HostingFinancialName
	ledgerSeq:             #HostingMoney
	currency:              =~"^[A-Z]{3}$"
	periodStartMs:         #HostingMoney
	periodEndMs:           #HostingMoney & >periodStartMs
	capMicros:             #HostingMoney
	settledMicros:         #HostingMoney
	committedMicros:       #HostingMoney
	unresolvedMicros:      #HostingMoney
	recoveryReserveMicros: #HostingMoney
	observedAtMs:          #HostingMoney
	validUntilMs:          #HostingMoney & >observedAtMs
	providerAccountId?:    string
	periodKind?:           string & !=""
}
#HostingUsageBound: {
	resourceName:     #HostingFinancialName
	unit:             #HostingFinancialName
	expectedQuantity: number & >=0
	boundedQuantity:  number & >=expectedQuantity
}
#HostingPriceQuote: {
	id:                #HostingFinancialName
	resourceName:      string & !=""
	definitionId:      string & !=""
	providerId:        string & !=""
	providerAccountId: #HostingFinancialName
	currency:          =~"^[A-Z]{3}$"
	rateMicros:        #HostingMoney
	billingUnit:       string & !=""
	billingPeriodMs:   #HostingMoney
	minimumQuantity:   number & >=0
	roundUpQuantity:   bool
	source:            #HostingFinancialName
	observedAtMs:      #HostingMoney
	validUntilMs:      #HostingMoney & >observedAtMs
	liabilityEndsAtMs: #HostingMoney
	entitlementId?:    string
	components?:       [...#HostingChargeComponent]
}
#HostingChargeComponent: {
	id:                #HostingFinancialName
	providerAccountId: #HostingFinancialName
	costClass:         #HostingFinancialName
	expectedMicros:    #HostingMoney
	boundedMicros:     #HostingMoney & >=expectedMicros
	entitlementId?:    string
}
#HostingProviderCharge: {
	providerAccountId: string & !=""
	expectedMicros:    #HostingMoney
	reservedMicros:    #HostingMoney & >=expectedMicros
}
#HostingEntitlementClaim: {
	entitlementId: string & !=""
	unit:          string & !=""
	quantity:      number & >=0
	costClass:     string & !=""
}
#HostingEntitlement: {
	id:                #HostingFinancialName
	providerAccountId: #HostingFinancialName
	currency:          =~"^[A-Z]{3}$"
	unit:              #HostingFinancialName
	remainingQuantity: number & >=0
	validUntilMs:      #HostingMoney
	definitionIds:     [...string]
	costClasses?:      [...#HostingFinancialName]
	periodId:          #HostingFinancialName
}
#HostingPlanningInput: {
	budget:              #HostingBudgetSnapshot
	nowMs:               #HostingMoney
	horizonEndMs:        #HostingMoney & >nowMs & <=budget.periodEndMs
	maxObservationAgeMs: #HostingMoney
	quotes:              [...#HostingPriceQuote]
	usages:              [...#HostingUsageBound]
	entitlements:        [...#HostingEntitlement]
	providerBudgets:     [...#HostingBudgetSnapshot & {providerAccountId: #HostingFinancialName}]

	budgetPolicy?: {...}
}
#HostingResourceCommitment: {
	resourceName:                string & !=""
	definitionId:                string & !=""
	quoteId:                     string & !=""
	providerAccountId:           string & !=""
	entitlementId:               string
	expectedMicros:              #HostingMoney
	reservedMicros:              #HostingMoney & >=expectedMicros
	reservedEntitlementQuantity: number & >=0
	providerCharges:             [...#HostingProviderCharge]
	entitlementClaims:           [...#HostingEntitlementClaim]
}
#HostingPlanCommitment: {
	budgetId:       #HostingFinancialName
	tenantId:       #HostingFinancialName
	scopeId:        #HostingFinancialName
	periodId:       #HostingFinancialName
	policyRevision: #HostingFinancialName
	ledgerSeq:      #HostingMoney
	currency:       =~"^[A-Z]{3}$"
	expectedMicros: #HostingMoney
	reservedMicros: #HostingMoney & >=expectedMicros
	validUntilMs:   #HostingMoney
	allocations:    [...#HostingResourceCommitment]
	commitmentHash: =~"^sha256:[a-f0-9]{64}$"
	evidence:       #HostingPlanningInput
}
