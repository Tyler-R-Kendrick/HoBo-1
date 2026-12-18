package alchemycontracts

import "list"

#HostedPrimitiveProps: {
	bindleName:        string & !=""
	kind:              "guardrail" | "experiment" | "wasm-component"
	name:              string & !=""
	stableId:          string & !=""
	revision:          string & =~"^sha256:[a-f0-9]{64}$"
	declarationDigest: string & =~"^sha256:[a-f0-9]{64}$"
	operations:        list.UniqueItems()
	if kind == "guardrail" {
		operations: [..."check"]
	}
	if kind == "experiment" {
		operations: [...("assign" | "expose" | "analyze")]
	}
	if kind == "wasm-component" {
		operations: []
	}
}
