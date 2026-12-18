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

export const HOSTINGER_PROVIDER_ID = "@hobo/cloud-hostinger";

// Hostinger's data-centre slugs (Phoenix, Boston, Amsterdam, London, São
// Paulo, Mumbai, Singapore, Tokyo). Transcribed from the public locations list,
// not discovered from the account — a location this list is missing is a gap in
// the transcription, never a claim that Hostinger does not serve it.
export const DEFAULT_REGIONS = [
	"phx",
	"bos",
	"ams",
	"lon",
	"sao",
	"mum",
	"sgp",
	"tyo",
];

export type PublishedManifestDocuments = ManifestBundle;

// Declared marginal-cost facts per equivalence class — REAL public list-price
// magnitudes (representative SKUs, declared-provider source), so min-cost
// ranking has honest inputs rather than uniform zeros. Hostinger prices per
// month on a term commitment, so the VPS figure is the monthly plan price
// divided by 730 to make it comparable with the hourly providers; the deep
// multi-year discount Hostinger advertises is a real saving this fact does not
// model, so this over-states the marginal cost rather than under-stating it.
//
// The MySQL price is a genuine zero, and that is not a placeholder: a database
// is included in the hosting plan rather than billed separately, so the
// marginal cost of the database itself really is nothing. The `included: 730`
// free-tier fact is what carries the "it comes with the plan" meaning; a
// nonzero invented price would be the dishonest choice here.
export const COST_FACTS = {
	"web/service": {
		sku: "hostinger.vps.kvm1.instance-hour",
		unit: "instance-hour",
		marginalPrice: "0.0080",
		included: 0,
	},
	"database/mysql": {
		sku: "hostinger.mysql.database-hour",
		unit: "database-hour",
		marginalPrice: "0.0000",
		included: 730,
	},
};

export interface HostingerManifestInput {
	providerId?: string;
	regions?: string[];
	ports?: InitialCapabilityPort[];
}

export function publishCapabilityManifest(
	input: HostingerManifestInput = {},
): PublishedManifestDocuments {
	const providerId = input.providerId ?? HOSTINGER_PROVIDER_ID;
	const regions = input.regions ?? DEFAULT_REGIONS;
	const ports = input.ports ?? INITIAL_CAPABILITY_PORTS;
	return publishMappedManifest({
		providerId,
		regions,
		ports,
		classes: EQUIVALENCE_CLASSES,
		rates: COST_FACTS,
		transcribedOn: "2026-08-19",
		status: (fact) => (Number(fact.marginalPrice) > 0 ? "estimate" : "unknown"),
		auth: {
			mode: "svid-federation",
			tokenAudience: `spiffe://hobo/providers/${providerId.replace("@hobo/", "")}`,
			exchange: "hobo:broker-credential-locator",
		},
	});
}

export type { PublishedManifestParseResult } from "@hobo/core";
export { parsePublishedManifest } from "@hobo/core";
