import { Yard } from "@hobo/yard-cloudflare";

const cache = Yard({
	name: "reports",
	primitives: { workerModules: {} },
});

export default [
	{
		schemaVersion: "hobo.solution-recipe/v1",
		id: "recipe.reports.edge-cache/v1",
		displayName: "Report cache",
		description: "Keep generated reports in the team's edge KV namespace.",
		yards: [
			{
				yard: cache,
				resourceOnly: true,
				sponsored: true,
				lease: {
					bootstrapClass: "sponsor",
					cleanupPolicy: "delete",
					renewable: true,
					claimByMsFromStart: 86_400_000,
				},
			},
		],
		placements: [
			{
				placementId: "cache",
				yard: cache,
				primitive: "kv",
				capabilityRef: "cache",
				satisfiesProfileId: "kv.key-value/v1",
				claim: {
					mode: "none",
					atomicity: "single-resource",
					actionCount: 0,
					creatorAuthorityAfterClaim: "absent",
				},
			},
		],
		delivers: {
			claimCount: 0,
			claimKind: "provider-native",
			persistence: "persistent",
			realtime: "none",
			credentialCustody: "secret-ref",
			bootstrap: "sponsored",
		},
		bootstrap: {
			sponsoredCostCapMinorUnits: 0,
			sourceDisclosure: "not-applicable",
			offerTtlMs: 900_000,
		},
	},
];
