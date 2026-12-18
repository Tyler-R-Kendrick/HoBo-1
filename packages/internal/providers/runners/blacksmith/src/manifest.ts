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
export const BLACKSMITH_PROVIDER_ID = "@hobo/runners-blacksmith";

// public-contract: the Blacksmith runs-on label the fast-runner lane targets.
export const BLACKSMITH_RUNS_ON_DEFAULT = "blacksmith-4vcpu-ubuntu-2204";

export const DEFAULT_REGIONS = ["global"];

// Declared cost facts — Blacksmith public list prices TRANSCRIBED BY HOBO from
// the vendor's published pricing page ($0.004/min for the 4-vCPU Linux class,
// with 3,000 free minutes/month). With GitHub and Blacksmith both registered
// the Dispatcher gets its first real price/performance choice for the same job.
//
// Ranking input, never billing input, and NOT attested by the provider —
// `declared-provider` marks a declared fact as opposed to an
// `observed-executor` measured one. See COST_SOURCE/PROVIDER_TERMS below and
// ADR-0129 §5.
// public-contract: where Blacksmith's published rates were read from, and when.
export const COST_SOURCE: CostProvenance = {
	sourceUrl: "https://www.blacksmith.sh/pricing",
	transcribedOn: "2026-07-27",
};

// public-contract: Blacksmith's terms of service. §3 prohibits acting as a
// service bureau or otherwise letting third parties use the Services — the
// adapter is only ever pointed at the operator's OWN Blacksmith org
// (ADR-0129 §1).
export const PROVIDER_TERMS: ProviderTerms = {
	url: "https://docs.blacksmith.sh/about/terms-of-service",
	reviewedOn: "2026-07-27",
};

export const COST_FACTS = {
	[RUNNER_CATEGORY]: {
		sku: CATEGORY_SKUS[RUNNER_CATEGORY],
		unit: "minute",
		marginalPrice: "0.0040",
		included: 3000,
	},
	[BUILD_MACHINE_CATEGORY]: {
		sku: CATEGORY_SKUS[BUILD_MACHINE_CATEGORY],
		unit: "minute",
		marginalPrice: "0.0040",
		included: 3000,
	},
} satisfies Record<
	ExecutionHostCategory,
	{ sku: string; unit: string; marginalPrice: string; included: number }
>;
export type BlacksmithManifestInput = GithubRunnerManifestInput;

const manifests = defineExecutionHostManifests({
	providerId: BLACKSMITH_PROVIDER_ID,
	regions: DEFAULT_REGIONS,
	adapter: "blacksmith",
	terms: PROVIDER_TERMS,
	source: COST_SOURCE,
	facts: COST_FACTS,
	hosts: {
		[RUNNER_CATEGORY]: {
			features: ["ci-job", "workflow-dispatch", "fast-runner"],
			runsOn: BLACKSMITH_RUNS_ON_DEFAULT,
		},
		[BUILD_MACHINE_CATEGORY]: {
			features: ["container-build", "ghcr-publish", "docker-layer-cache"],
			runsOn: BLACKSMITH_RUNS_ON_DEFAULT,
		},
	},
	auth: {
		mode: "github-app-installation",
		tokenAudience: "api.github.com",
		exchange: "hobo:brokered-installation-token",
		substrate: {
			vendor: "blacksmith",
			exchange: "hobo:brokered-blacksmith-org-token",
			tokenAudience: "api.blacksmith.sh",
		},
	},
	secretError: "auth.staticSecrets must be false (brokered credentials only)",
});

export const executionHostManifest = manifests.executionHostManifest;
export const publishCapabilityManifest = manifests.publishCapabilityManifest;
export const parsePublishedManifest = manifests.parsePublishedManifest;
