package secret_store_claim

// Constraints for the secret store a deploy chooses (ADR-0179 amendment,
// 2026-11-12). Field names are the protobuf JSON names.

#Kind: string & =~"^[a-z0-9][a-z0-9.-]{0,95}$"

#Https: string & =~"^https://[A-Za-z0-9.-]+(:[0-9]{1,5})?(/[A-Za-z0-9._~/-]*)?$"

#Id: string & =~"^[A-Za-z0-9_-]{1,64}$"

#SecretStoreOffer: {
	kind:                #Kind
	preference:          int & >=1 & <=16
	claimMechanism:      "auth-md-claim" | "provider-claim-url" | "hobo-sealed-claim" | "owner-sign-in"
	claimWindowMinutes?: int & >=0 & <=10080
	runtimeBinding:      "built" | "designed"
	cost:                string & =~"^.{1,400}$"
	availability:        string & =~"^.{1,400}$"
	sourceUrl:           #Https
	checkedAt:           string & =~"^[0-9]{4}-[0-9]{2}-[0-9]{2}$"
	provider:            #Kind
	runtimeAuth:         "workload-identity" | "stored-token"
	// A provider claim URL has a deadline; HoBo's sealed claim sets its own.
	if claimMechanism == "provider-claim-url" {claimWindowMinutes: >0}
}

#SecretStoreEvidence: {
	kind:      #Kind
	available: bool
	detail?:   string & =~"^[^\\n]{0,200}$"
	// An unavailable offer says why.
	if !available {detail: !=""}
}

#SecretStoreSkip: {
	kind:   #Kind
	reason: string & !=""
}

#SecretStoreSelection: {
	capability:   "secrets.config-service/v1"
	selectedKind: #Kind
	skipped?:     [...{kind: #Kind, reason: string & !=""}]
	decidedAt:    string & =~"^[0-9]{4}-[0-9]{2}-[0-9]{2}T"
}

#SecretStoreClaim: #SecretStoreOffer
