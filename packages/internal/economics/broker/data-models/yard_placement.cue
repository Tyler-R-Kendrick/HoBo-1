package broker

import (
	"list"
	"strings"
)

#PlacementNonblank: string & !~"^[\\x{0009}-\\x{000D}\\x{0020}\\x{00A0}\\x{1680}\\x{2000}-\\x{200A}\\x{2028}\\x{2029}\\x{202F}\\x{205F}\\x{3000}\\x{FEFF}]*$"
#CampNonblank:      #PlacementNonblank
#YardIdNonblank:    #PlacementNonblank
#U64:               string & =~"^(0|[1-9][0-9]{0,19})$"

#PlacementLabelEntry: {
	key:   string
	value: string
}

#CampPlacementLayout: {
	id?:                   string
	env?:                  string
	env_type?:             #CampNonblank & !~"/"
	require?:              [...#CampNonblank]
	prefer?:               [...#CampNonblank]
	runtime_requirements?: [...#CampNonblank]
	canonical_labels?:     [...#PlacementLabelEntry]
}

#YardShape: {
	provider_id?:      "" | #PlacementNonblank
	runtime_id?:       "" | #PlacementNonblank
	regions:           [...#PlacementNonblank]
	require:           [...#PlacementNonblank]
	prefer:            [...#PlacementNonblank]
	residency?:        [...#PlacementNonblank]
	isolation?:        [...#PlacementNonblank]
	network?:          [...#PlacementNonblank]
	component_hosts?:  [...#PlacementNonblank]
	camps?:            [...#CampPlacementLayout]
	canonical_labels?: [...#PlacementLabelEntry]
	properties_json?:  string
}

#YardPlacementRequest: {
	request_id:                 string & !=""
	selection_mode:             "exact" | "compatible" | "compatible-or-generate"
	requested_yard_id?:         #YardIdNonblank
	requested_shape:            #YardShape
	bindle_manifest_hash:       string & !=""
	bindle_requirements_hash:   string & !=""
	allow_generation_requested: bool
	if selection_mode == "exact" {
		requested_yard_id!: #YardIdNonblank
	}
}

#BindleRequirements: {
	require?:          [...#PlacementNonblank]
	prefer?:           [...#PlacementNonblank]
	runtimes?:         [...#PlacementNonblank]
	canonical_labels?: [...#PlacementLabelEntry]
}

#YardResourceRequest: {
	resource_id: #PlacementNonblank
	port:        #PlacementNonblank
	features?:   [...#PlacementNonblank]
	region?:     #PlacementNonblank
}

#CampPlacementInput: {
	selection_mode: "exact" | "compatible" | "compatible-or-generate"
	camp_id?:       #CampNonblank
	layout!:        #CampPlacementLayout
	if selection_mode == "exact" {
		camp_id!: #CampNonblank
	}
}

#YardInstanceRegistration: {
	schema_version:   string & !=""
	yard_id:          string & !=""
	owner_tenant_id:  string & !=""
	provider_id:      string & !=""
	runtime_id:       string & !=""
	status:           string & !=""
	registration_seq: #U64
}

#YardInventorySnapshot: {
	schema_version: string & !=""
	broker_id:      string & !=""
	seq:            #U64
	content_hash:   string & !=""
	yards:          [...#YardInstanceRegistration]
}

#YardRuntimeRegistration: {
	schema_version:         string & !=""
	runtime_id:             string & !=""
	provider_id:            string & !=""
	version:                string & !=""
	generator_connector_id: string & !=""
	status:                 string & !=""
	priority:               int
	is_default:             bool
}

#BindleDeploymentRequest: {
	schema_version!:      "hobo.bindle-deployment-request/v1"
	request_id:           string & !=""
	bindle_name:          string & !=""
	manifest_hash:        string & !=""
	yard:                 #YardPlacementRequest
	objective:            #PlacementNonblank & strings.MaxRunes(128)
	spend_estimate_usd:   number & >=0
	owner_tenant_id:      string & !=""
	bindle_requirements!: #BindleRequirements
	resources?:           [...#YardResourceRequest]
	camp?:                #CampPlacementInput
	request_digest:       string & =~"^sha256:[0-9a-f]{64}$"
	yard: requested_shape: properties_json!: string
}

#YardMicros: int & >=0 & <=9007199254740991
#YardBudgetIdentity: {
	tenant_id:       string & !=""
	budget_id:       string & !=""
	period_id:       string & !=""
	policy_revision: string & !=""
}
#YardAccountExposure:  {provider_account_id: string & !="", liability_micros: *0 | #YardMicros}
#YardEntitlementClaim: {bucket_id: string & !="", unit: string & !="", units: *0 | #YardMicros, kind: "allowance" | "credit" | "commitment"}
#YardAccountRowsMatch: {
	left:    [...#YardAccountExposure]
	right:   [...#YardAccountExposure]
	_limit:  true & (len(left) <= 256 && len(right) <= 256)
	_length: true & (len(left) == len(right))
	for i, row in left {
		"matching/\(i)": true & list.Contains([for item in right {{provider_account_id: item.provider_account_id, liability_micros: item.liability_micros}}], {provider_account_id: row.provider_account_id, liability_micros: row.liability_micros})
	}
	for i, leftRow in left
	for j, rightRow in left
	if j > i {"unique/\(i)/\(j)": true & (leftRow.provider_account_id != rightRow.provider_account_id)}
}
#YardClaimRowsMatch: {
	left:    [...#YardEntitlementClaim]
	right:   [...#YardEntitlementClaim]
	_limit:  true & (len(left) <= 256 && len(right) <= 256)
	_length: true & (len(left) == len(right))
	for i, row in left {
		"matching/\(i)": true & list.Contains([for item in right {{kind: item.kind, bucket_id: item.bucket_id, unit: item.unit, units: item.units}}], {kind: row.kind, bucket_id: row.bucket_id, unit: row.unit, units: row.units})
	}
	for i, leftRow in left
	for j, rightRow in left
	if j > i {"unique/\(i)/\(j)": true & (leftRow.kind != rightRow.kind || leftRow.bucket_id != rightRow.bucket_id || leftRow.unit != rightRow.unit)}
}
#YardHostingQuote: {
	quote_id:               string & !=""
	yard_id:                string & !=""
	provider_id:            string & !=""
	owner_tenant_id:        string & !=""
	currency:               "USD"
	total_micros:           *0 | #YardMicros
	liability_bound_micros: #YardMicros & >=total_micros
	observed_at:            string & !=""
	valid_until:            string & !=""
	components:             [{name: string & !="", cost_micros: *0 | #YardMicros}, ...{name: string & !="", cost_micros: *0 | #YardMicros}]
	_components_limit:      true & (len(components) <= 256)
	total_micros:           list.Sum([for component in components {component.cost_micros}])
	request_digest:         string & !=""
	work_digest:            string & =~"^sha256:[0-9a-f]{64}$"
	provider_accounts:      *[] | [...#YardAccountExposure]
	entitlement_claims:     *[] | [...#YardEntitlementClaim]
	financial_plan_hash:    *"" | string
	if len(provider_accounts) > 0 {
		liability_bound_micros: list.Sum([for account in provider_accounts {account.liability_micros}])
	}
}
#YardHostingPolicyProof: {
	request_digest:        string & !=""
	quote_id:              string & !=""
	quote_digest:          string & =~"^[0-9a-f]{64}$"
	identity:              #YardBudgetIdentity
	policy_hash:           string & !=""
	effect:                "allow" | "allow-degraded"
	evidence_ref:          string & !=""
	obligations_satisfied: true
}
#YardHostingReservation: {
	reservation_id:               string & !=""
	identity:                     #YardBudgetIdentity
	request_digest:               string & !=""
	quote_id:                     string & !=""
	quote_digest:                 string & =~"^[0-9a-f]{64}$"
	reserved_micros:              *0 | #YardMicros
	status:                       "held"
	actual_micros?:               #YardMicros
	ledger_seq:                   int & >=0 & <=4294967295
	usage_evidence_ref?:          string
	source_stopped_evidence_ref?: string
	provider_accounts:            *[] | [...#YardAccountExposure]
	entitlement_claims:           *[] | [...#YardEntitlementClaim]
	execution_digest?:            string
	financial_plan_hash:          *"" | string
	unbounded_exposure?:          false
}
#LocalHostingProof: {
	schema_version:         "hobo.local-hosting-proof/v1"
	binding_digest:         string & =~"^sha256:[0-9a-f]{64}$"
	effect:                 "allow" | "allow-degraded"
	obligations_satisfied:  true
	policy_hash:            string & =~"^sha256:[0-9a-f]{64}$"
	evidence_ref:           string & !=""
	liability_bound_micros: *0 | 0
}
#YardPlacementReceipt: {
	let R = self
	schema_version:       string & !=""
	request_id:           string & !=""
	broker_id:            string & !=""
	selected_yard_id:     string & !=""
	selected_provider_id: string & !=""
	selected_camp_id:     string & !=""
	cost_routing!:        "catalog" | "whole-quote"
	budget_evaluation!:   "evaluated" | "not-evaluated"
	funding_source!:      "budget" | "local-proof"
	inventory_hash:       string & !=""
	content_hash:         string & !=""
	(*{
		cost_routing!:         "catalog"
		budget_evaluation!:    "not-evaluated"
		funding_source!:       "local-proof"
		local_hosting_proof:   #LocalHostingProof
		hosting_quote?:        _|_
		hosting_policy_proof?: _|_
		budget_reservation?:   _|_
	} | {
		budget_evaluation!:   "evaluated"
		funding_source!:      "budget"
		local_hosting_proof?: _|_
		hosting_quote:        #YardHostingQuote & {yard_id: R.selected_yard_id, provider_id: R.selected_provider_id}
		hosting_policy_proof: #YardHostingPolicyProof & {
			request_digest: R.hosting_quote.request_digest
			quote_id:       R.hosting_quote.quote_id
			identity: tenant_id: R.hosting_quote.owner_tenant_id
		}
		budget_reservation: #YardHostingReservation & {
			request_digest:      R.hosting_quote.request_digest
			quote_id:            R.hosting_quote.quote_id
			quote_digest:        R.hosting_policy_proof.quote_digest
			identity:            R.hosting_policy_proof.identity
			reserved_micros:     R.hosting_quote.liability_bound_micros
			financial_plan_hash: R.hosting_quote.financial_plan_hash
			_accounts:           #YardAccountRowsMatch & {left: R.hosting_quote.provider_accounts, right: R.budget_reservation.provider_accounts}
			_claims:             #YardClaimRowsMatch & {left: R.hosting_quote.entitlement_claims, right: R.budget_reservation.entitlement_claims}
		}
	})
}
