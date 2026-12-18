import {
	type ManifestBundle,
	publishMappedManifest,
} from "@hobo/core/provider-mapping";
import {
	EQUIVALENCE_CLASSES,
	INITIAL_CAPABILITY_PORTS,
	type InitialCapabilityPort,
} from "./equivalence.js";

export {
	AUTH_SCHEMA,
	CAPABILITIES_SCHEMA,
	COST_SCHEMA,
	MANIFEST_SCHEMA,
} from "@hobo/core";

export const GCP_PROVIDER_ID = "@hobo/cloud-gcp";

export const DEFAULT_REGIONS = ["us-central1", "us-east1", "europe-west1"];

export type PublishedManifestDocuments = ManifestBundle;

export const COST_FACTS = {
	"web/service": {
		sku: "gcp.cloudrun.vcpu-hour",
		unit: "vCPU-hour",
		marginalPrice: "0.0864",
		included: 50,
	},
	kv: {
		sku: "gcp.firestore.write",
		unit: "write",
		marginalPrice: "0.0000009",
		included: 600_000,
	},
	objectStore: {
		sku: "gcp.gcs.storage.gb-month",
		unit: "GB-month",
		marginalPrice: "0.0200",
		included: 5,
	},
	"database/postgres": {
		sku: "gcp.cloudsql.postgres.instance-hour",
		unit: "instance-hour",
		marginalPrice: "0.0150",
		included: 0,
	},
	queue: {
		sku: "gcp.pubsub.gib",
		unit: "GiB",
		marginalPrice: "0.0400",
		included: 10,
	},
	cache: {
		sku: "gcp.memorystore.gb-hour",
		unit: "GB-hour",
		marginalPrice: "0.0490",
		included: 0,
	},
};

export interface GcpManifestInput {
	providerId?: string;
	regions?: string[];
	ports?: InitialCapabilityPort[];
}

export function publishCapabilityManifest(
	input: GcpManifestInput = {},
): PublishedManifestDocuments {
	const providerId = input.providerId ?? GCP_PROVIDER_ID;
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
			tokenAudience:
				"//iam.googleapis.com/projects/-/locations/global/workloadIdentityPools/hobo",
			exchange: "gcp:WorkloadIdentityFederation",
		},
	});
}

export type { PublishedManifestParseResult } from "@hobo/core";
export { parsePublishedManifest } from "@hobo/core";
