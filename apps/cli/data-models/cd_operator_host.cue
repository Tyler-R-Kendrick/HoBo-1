package hobo

#CdOperatorName:   =~"^[A-Za-z0-9_][A-Za-z0-9_.@+-]{0,127}$"
#CdOperatorDigest: =~"^sha256:[0-9a-f]{64}$"
#CdOperatorRole:   "reader" | "proposal-agent" | "approver" | "executor" | "incident-operator"

#CdOperatorGrant: {
	sessionDigest: #CdOperatorDigest
	actor:         #CdOperatorName
	role:          #CdOperatorRole
	apps:          [#CdOperatorName, ...#CdOperatorName]
	issuedAt:      int & >=0 & <=9007199254740991
	expiresAt:     int & >0 & <=9007199254740991
}

#CdOperatorHost: {
	v!:        1
	audience!: "cd-operator"
	tenant:    #CdOperatorName
	origin:    =~"^https://[^/?#@ ]{1,253}$"
	grants!:   [...#CdOperatorGrant]
}
