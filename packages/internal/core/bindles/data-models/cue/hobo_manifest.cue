package manifest

import (
	"regexp"
	"strings"
	"struct"
)

#ResourceId: string & =~"^[A-Za-z][A-Za-z0-9_-]*$"

#ResourceType: "data.v1" | "component.v1" | "website.v1"

#RuntimeKind: "wasm" | "container"

#TriggerKind: "topic-subscribe" | "schedule-cron" | "blob-event"

#TriggerExportInterface:
	"hobo:trigger/topic-subscriber" |
		"hobo:trigger/scheduled-run" |
		"hobo:trigger/blob-event"

#ComponentHost: {
	kind:    string & !=""
	version: string & !=""
}

#Link: {
	import: string & !=""
	to:     string & !=""
}

#Resource: {
	type:              ResourceType
	port?:             string & !=""
	paradigm?:         string
	allow?:            [...string]
	connectionString?: string
	image?:            string
	runtime?:          #RuntimeKind
	exports?:          [...string]
	links?:            [...#Link]
	endpoints?:        {...}
	env?: [string]: string
	annotations?: {...}
	bind?:        [...#ResourceId]
	policy?: {
		budget?:       _|_
		budgetPolicy?: _|_
		...
	}

	if type == "data.v1" {
		port: string & !=""
	}
}

#TriggerEdge: {
	id:              string & !=""
	kind:            #TriggerKind
	resourceId:      string & #ResourceId
	exportInterface: #TriggerExportInterface
	event?:          string
}

#ScopedBudgetPolicy: {
	schemaVersion:     "hobo.budget-policy/v1"
	tenantId:          string & !=""
	budgetId:          string & !=""
	periodId:          string & !=""
	revision:          string & !=""
	workloads:         [string & !="", ...string & !=""]
	currency:          "USD"
	limitMicros:       int & >=0 & <=9007199254740991
	objective:         "min-cost" | "maximize-credits"
	enforcement:       "strict" | "conservative"
	periodKind:        "manual" | "fixed-window"
	periodStartsAtMs?: int & >=0
	periodEndsAtMs?:   int & >=0
	if periodKind == "fixed-window" {
		periodStartsAtMs: int & >=0 & <=9007199254740991
		periodEndsAtMs:   int & >periodStartsAtMs & <=9007199254740991
	}
	if periodKind == "manual" {
		periodStartsAtMs?: _|_
		periodEndsAtMs?:   _|_
	}
	constraints?: [...close({key: string & !="", workload: string & !="", unit: string & !="", maximum: int & >=0 & <=9007199254740991, target?: string})]
}

#Manifest: {
	schema:        "hobo.manifest/v1"
	componentHost: #ComponentHost
	resources: {
		[string & #ResourceId]: #Resource
	} & struct.MinFields(1)
	triggerEdges?: [...#TriggerEdge]
	policy?: {
		budget?:       _|_
		budgetPolicy?: #ScopedBudgetPolicy
		...
	}

	for rid, resource in resources if resource.links != _|_ {
		for i, link in resource.links {
			"link_import_\(rid)_\(i)": resources[link.to].port & link.import
		}
	}

	for rid, resource in resources if resource.bind != _|_ {
		for i, target in resource.bind {
			"bind_target_\(rid)_\(i)": resources[target].type
		}
	}

	for rid, resource in resources if resource.env != _|_ {
		for key, value in resource.env if strings.HasPrefix(value, "{") {
			let token = strings.TrimSuffix(strings.TrimPrefix(value, "{"), "}")
			let resourceId = strings.SplitN(token, ".", 2)[0]
			"lazy_ref_\(rid)_\(key)": resources[resourceId].type
		}
		for key, value in resource.env if strings.HasPrefix(value, "${resources.") {
			let match = regexp.FindSubmatch("^\\$\\{resources\\.[^#]+#([A-Za-z][A-Za-z0-9_-]*)\\.outputs\\..+\\}$", value)
			"placeholder_ref_\(rid)_\(key)": resources[match[1]].type
		}
	}
}

ComponentHost: #ComponentHost
Link:          #Link
Resource:      #Resource
TriggerEdge:   #TriggerEdge
Manifest:      #Manifest
ResourceType:  #ResourceType
RuntimeKind:   #RuntimeKind
TriggerKind:   #TriggerKind
