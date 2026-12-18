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

export const DIGITALOCEAN_PROVIDER_ID = "@hobo/cloud-digitalocean";

// DigitalOcean's datacenter slugs. Transcribed from the public regions list,
// not discovered from the account — a region this list is missing is a gap in
// the transcription, never a claim that DigitalOcean does not serve it.
export const DEFAULT_REGIONS = [
	"nyc3",
	"sfo3",
	"ams3",
	"fra1",
	"lon1",
	"sgp1",
	"tor1",
	"blr1",
	"syd1",
];

export type PublishedManifestDocuments = ManifestBundle;

// Declared marginal-cost facts per equivalence class — REAL public list-price
// magnitudes (representative SKUs, declared-provider source), so min-cost
// ranking has honest inputs rather than uniform zeros. DigitalOcean prices most
// of these per month at a fixed plan size; the monthly plan price is divided by
// 730 to express the same fact per hour, because a marginal price the ranker
// cannot compare across providers is not a usable input.
export const COST_FACTS = {
	"web/service": {
		sku: "digitalocean.app-platform.basic-xxs.instance-hour",
		unit: "instance-hour",
		marginalPrice: "0.0070",
		included: 0,
	},
	objectStore: {
		sku: "digitalocean.spaces.storage.gb-month",
		unit: "GB-month",
		marginalPrice: "0.0200",
		included: 250,
	},
	"database/postgres": {
		sku: "digitalocean.managed-postgres.db-s-1vcpu-1gb.instance-hour",
		unit: "instance-hour",
		marginalPrice: "0.0223",
		included: 0,
	},
	cache: {
		sku: "digitalocean.managed-valkey.db-s-1vcpu-1gb.node-hour",
		unit: "node-hour",
		marginalPrice: "0.0223",
		included: 0,
	},
};

export interface DigitalOceanManifestInput {
	providerId?: string;
	regions?: string[];
	ports?: InitialCapabilityPort[];
}

export function publishCapabilityManifest(
	input: DigitalOceanManifestInput = {},
): PublishedManifestDocuments {
	const providerId = input.providerId ?? DIGITALOCEAN_PROVIDER_ID;
	const regions = input.regions ?? DEFAULT_REGIONS;
	const ports = input.ports ?? [...INITIAL_CAPABILITY_PORTS];
	return publishMappedManifest({
		providerId,
		regions,
		ports,
		classes: EQUIVALENCE_CLASSES,
		rates: COST_FACTS,
		transcribedOn: "2026-08-19",
		status: () => "estimate",
		auth: {
			mode: "svid-federation",
			tokenAudience: `spiffe://hobo/providers/${providerId.replace("@hobo/", "")}`,
			exchange: "hobo:broker-credential-locator",
		},
	});
}

export type { PublishedManifestParseResult } from "@hobo/core";
export { parsePublishedManifest } from "@hobo/core";
