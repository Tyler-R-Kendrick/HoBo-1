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

export const AZURE_PROVIDER_ID = "@hobo/cloud-azure";

export const DEFAULT_REGIONS = ["eastus", "westus2", "westeurope"];

export type PublishedManifestDocuments = ManifestBundle;

// Declared marginal-cost facts per equivalence class — REAL public list-price
// magnitudes (representative SKUs, declared-provider source), so min-cost
// ranking has honest inputs rather than uniform zeros.
export const COST_FACTS = {
	"web/service": {
		sku: "azure.containerapps.vcpu-hour",
		unit: "vCPU-hour",
		marginalPrice: "0.0410",
		included: 50,
	},
	kv: {
		sku: "azure.cosmos.ru",
		unit: "request-unit",
		marginalPrice: "0.00000025",
		included: 1_000,
	},
	objectStore: {
		sku: "azure.blob.storage.gb-month",
		unit: "GB-month",
		marginalPrice: "0.0184",
		included: 5,
	},
	"database/postgres": {
		sku: "azure.postgres.flexible.instance-hour",
		unit: "instance-hour",
		marginalPrice: "0.0170",
		included: 750,
	},
	queue: {
		sku: "azure.servicebus.operation",
		unit: "operation",
		marginalPrice: "0.0000005",
		included: 1_000_000,
	},
	cache: {
		sku: "azure.redis.cache-hour",
		unit: "cache-hour",
		marginalPrice: "0.0220",
		included: 0,
	},
};

export interface AzureManifestInput {
	providerId?: string;
	regions?: string[];
	ports?: InitialCapabilityPort[];
}

export function publishCapabilityManifest(
	input: AzureManifestInput = {},
): PublishedManifestDocuments {
	const providerId = input.providerId ?? AZURE_PROVIDER_ID;
	const regions = input.regions ?? DEFAULT_REGIONS;
	const ports = input.ports ?? INITIAL_CAPABILITY_PORTS;
	return publishMappedManifest({
		providerId,
		regions,
		ports,
		classes: EQUIVALENCE_CLASSES,
		rates: COST_FACTS,
		transcribedOn: "2026-07-27",
		auth: {
			mode: "svid-federation",
			tokenAudience: "api://AzureADTokenExchange",
			exchange: "azuread:WorkloadIdentityFederation",
		},
	});
}

export type { PublishedManifestParseResult } from "@hobo/core";
export { parsePublishedManifest } from "@hobo/core";
