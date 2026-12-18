export type {
	PublishedManifestDocuments,
	PublishedManifestParseResult,
} from "@hobo/runners-github";

import {
	BUILD_MACHINE_CATEGORY,
	CATEGORY_SKUS,
	type CostProvenance,
	defineExecutionHostManifests,
	type ExecutionHostCategory,
	type GithubRunnerManifestInput,
	type ProviderTerms,
	RUNNER_CATEGORY,
} from "@hobo/runners-github";

export { AUTH_SCHEMA, CAPABILITIES_SCHEMA, MANIFEST_SCHEMA } from "@hobo/core";

// public-contract: the provider id every published document carries.
export const DEPOT_PROVIDER_ID = "@hobo/runners-depot";

// public-contract: the Depot runs-on label for Depot-managed Actions runners.
export const DEPOT_RUNS_ON_DEFAULT = "depot-ubuntu-22.04";

export const DEFAULT_REGIONS = ["global"];

// Observed ratios land as facts per build; this is the declared expectation.
// public-contract: the declared expected shared-cache hit rate for warm projects.
export const DEPOT_DECLARED_CACHE_HIT_RATE = "0.80";

// Declared cost facts — Depot public list magnitudes TRANSCRIBED BY HOBO from
// the vendor's published pricing page: Depot-managed Actions runners at
// $0.004/min, and remote build machines at $0.04/build-minute with 500
// included minutes/month. Ranking input, never billing input, and NOT attested
// by the provider (see COST_SOURCE/PROVIDER_TERMS below and ADR-0129 §5). The shared BuildKit cache is the economic point:
// a warm-cache Depot build does LESS metered work per identical build, so
// its EFFECTIVE cost can outrank a "free" cold GitHub build — CreditLedger
// ranking captures that through per-build observed cache facts.
// public-contract: where Depot's published rates were read from, and when.
export const COST_SOURCE: CostProvenance = {
	sourceUrl: "https://depot.dev/pricing",
	transcribedOn: "2026-07-27",
};

// public-contract: Depot's terms of service. A login may be used by one person
// only, so the adapter is only ever pointed at the operator's OWN Depot org
// (ADR-0129 §1).
export const PROVIDER_TERMS: ProviderTerms = {
	url: "https://depot.dev/terms-of-service",
	reviewedOn: "2026-07-27",
};

export const COST_FACTS = {
	[RUNNER_CATEGORY]: {
		sku: CATEGORY_SKUS[RUNNER_CATEGORY],
		unit: "minute",
		marginalPrice: "0.0040",
		included: 2000,
	},
	[BUILD_MACHINE_CATEGORY]: {
		sku: CATEGORY_SKUS[BUILD_MACHINE_CATEGORY],
		unit: "minute",
		marginalPrice: "0.0400",
		included: 500,
	},
} satisfies Record<
	ExecutionHostCategory,
	{ sku: string; unit: string; marginalPrice: string; included: number }
>;
export type DepotManifestInput = GithubRunnerManifestInput;

const manifests = defineExecutionHostManifests({
	providerId: DEPOT_PROVIDER_ID,
	regions: DEFAULT_REGIONS,
	adapter: "depot",
	terms: PROVIDER_TERMS,
	source: COST_SOURCE,
	facts: COST_FACTS,
	hosts: {
		[RUNNER_CATEGORY]: {
			features: ["ci-job", "workflow-dispatch", "depot-managed-runner"],
			runsOn: DEPOT_RUNS_ON_DEFAULT,
		},
		[BUILD_MACHINE_CATEGORY]: {
			features: ["container-build", "remote-buildkit", "shared-cache"],
			sharedCache: { declaredHitRate: DEPOT_DECLARED_CACHE_HIT_RATE },
		},
	},
	auth: {
		mode: "oidc-trust-exchange",
		tokenAudience: "api.depot.dev",
		exchange: "hobo:brokered-depot-project-token",
	},
	secretError: "auth.staticSecrets must be false (brokered tokens only)",
});

export const executionHostManifest = manifests.executionHostManifest;
export const publishCapabilityManifest = manifests.publishCapabilityManifest;
export const parsePublishedManifest = manifests.parsePublishedManifest;
