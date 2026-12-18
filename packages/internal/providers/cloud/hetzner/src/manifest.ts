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

export const HETZNER_PROVIDER_ID = "@hobo/cloud-hetzner";

// Hetzner's location slugs (Falkenstein, Nuremberg, Helsinki, Ashburn,
// Hillsboro, Singapore). Transcribed from the public locations list, not
// discovered from the account — a location this list is missing is a gap in
// the transcription, never a claim that Hetzner does not serve it.
export const DEFAULT_REGIONS = ["fsn1", "nbg1", "hel1", "ash", "hil", "sin"];

export type PublishedManifestDocuments = ManifestBundle;

// Declared marginal-cost facts per equivalence class — REAL public list-price
// magnitudes (representative SKUs, declared-provider source), so min-cost
// ranking has honest inputs rather than uniform zeros. Hetzner publishes a
// per-hour price alongside a monthly cap for Cloud Servers, so the hourly
// figure is used directly; the cap is a real saving this fact does not model,
// which under-states nothing and over-states nothing at the margin.
export const COST_FACTS = {
	"web/service": {
		sku: "hetzner.cloud-server.cx22.instance-hour",
		unit: "instance-hour",
		marginalPrice: "0.0060",
		included: 0,
	},
	objectStore: {
		sku: "hetzner.object-storage.storage.gb-month",
		unit: "GB-month",
		marginalPrice: "0.0060",
		included: 1000,
	},
};

export interface HetznerManifestInput {
	providerId?: string;
	regions?: string[];
	ports?: InitialCapabilityPort[];
}

export function publishCapabilityManifest(
	input: HetznerManifestInput = {},
): PublishedManifestDocuments {
	const providerId = input.providerId ?? HETZNER_PROVIDER_ID;
	const regions = input.regions ?? DEFAULT_REGIONS;
	const ports = input.ports ?? INITIAL_CAPABILITY_PORTS;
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
