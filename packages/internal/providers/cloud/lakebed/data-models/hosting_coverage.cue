package hobo

import "list"

#CoverageProductId: =~"^[a-z0-9][a-z0-9._/-]{0,127}$"

#TrafficOfferingId: "lb.lifecycle" | "lb.weighted" | "lb.health" | "lb.locality" |
	"edge.path" | "edge.header" | "edge.canary" | "dns.weighted" |
	"dns.failover" | "overlay.funnel" | "overlay.funnel.multi" |
	"inprocess.weighted" | "driver.route-bind" | "mesh.optional" |
	"observe.health" | "observe.location" | "resiliency.edge"

#UnresolvedHostingProduct: {
	productId:   #CoverageProductId
	reason:      string & =~"\\S"
	remediation: string & =~"\\S"
}

#AbsentTrafficOffering: {
	offeringId: #TrafficOfferingId
	reason:     string & =~"\\S"
}

#HostingCoverage: {
	contract:           "hobo.provider-hosting-coverage/v1"
	providerId:         "lakebed"
	resolvedProductIds: [#CoverageProductId, ...#CoverageProductId] & list.UniqueItems()
	unresolved:         [...#UnresolvedHostingProduct]
	traffic:            #TrafficCoverage
}

#TrafficCoverage: {
	kind:      string & =~"\\S"
	offerings: [#TrafficOfferingId, ...#TrafficOfferingId] & list.UniqueItems()
	fallbacks: [...#TrafficOfferingId] & list.UniqueItems()
	absent:    [...#AbsentTrafficOffering] & list.MinItems(17-len(offerings)) & list.MaxItems(17-len(offerings))
}

#LakebedCapsuleRecord: {
	deploymentId: =~"^[a-z0-9][a-z0-9-]{0,62}$"
	{
		state:           "live"
		url:             =~"^https://[a-z0-9-]+(\\.[a-z0-9-]+)*\\.lakebed\\.app$"
		artifactDigest?: =~"^sha256:[a-f0-9]{64}$"
	} | {
		state: "retired"
	}
}
