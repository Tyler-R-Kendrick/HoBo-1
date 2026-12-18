import {
	type ManifestBundle,
	publishMappedManifest,
} from "@hobo/core/provider-mapping";
import {
	EQUIVALENCE_CLASSES,
	INITIAL_CAPABILITY_PORTS,
	type InitialCapabilityPort,
} from "./equivalence.js";

// The schema ids are platform contract, so they live in @hobo/core and are
// re-exported here to keep this package's public surface unchanged.
export {
	AUTH_SCHEMA,
	CAPABILITIES_SCHEMA,
	COST_SCHEMA,
	MANIFEST_SCHEMA,
} from "@hobo/core";

export const LAKEBED_PROVIDER_ID = "@hobo/cloud-lakebed";

export const DEFAULT_REGIONS = ["global"];

export type PublishedManifestDocuments = ManifestBundle;

// Declared marginal-cost facts per equivalence class — REAL public list-price
// magnitudes (representative SKUs, declared-provider source), so min-cost
// ranking has honest inputs rather than uniform zeros.
export const COST_FACTS = {
	"web/service": {
		sku: "lakebed.capsule.request",
		unit: "request",
		marginalPrice: "0.0000010",
		included: 1_000_000,
	},
	kv: {
		sku: "lakebed.kv.operation",
		unit: "operation",
		marginalPrice: "0.0000005",
		included: 1_000_000,
	},
	objectStore: {
		sku: "lakebed.files.gb-month",
		unit: "GB-month",
		marginalPrice: "0.0300",
		included: 1,
	},
	"database/reactive": {
		sku: "lakebed.reactivedb.read-unit",
		unit: "read-unit",
		marginalPrice: "0.0000004",
		included: 1_000_000,
	},
} satisfies Record<
	InitialCapabilityPort,
	{ sku: string; unit: string; marginalPrice: string; included: number }
>;

export interface LakebedManifestInput {
	providerId?: string;
	regions?: string[];
	ports?: InitialCapabilityPort[];
}

export function publishCapabilityManifest(
	input: LakebedManifestInput = {},
): PublishedManifestDocuments {
	const providerId = input.providerId ?? LAKEBED_PROVIDER_ID;
	const regions = input.regions ?? DEFAULT_REGIONS;
	const ports = input.ports ?? [...INITIAL_CAPABILITY_PORTS];
	return publishMappedManifest({
		providerId,
		regions,
		ports,
		classes: EQUIVALENCE_CLASSES,
		rates: COST_FACTS,
		transcribedOn: "2026-07-27",
		status: () => "estimate",
		auth: {
			mode: "svid-federation",
			tokenAudience: "lakebed.deploy",
			exchange: "hobo:brokered-deploy-token",
		},
	});
}

export type { PublishedManifestParseResult } from "@hobo/core";
export { parsePublishedManifest } from "@hobo/core";
