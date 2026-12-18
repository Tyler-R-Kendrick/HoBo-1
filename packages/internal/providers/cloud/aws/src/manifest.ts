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

export const AWS_PROVIDER_ID = "@hobo/cloud-aws";

export const DEFAULT_REGIONS = ["us-east-1", "us-west-2", "eu-west-1"];

export type PublishedManifestDocuments = ManifestBundle;

// Declared marginal-cost facts per equivalence class — REAL public list-price
// magnitudes (representative SKUs, declared-provider source), so min-cost
// ranking has honest inputs rather than uniform zeros.
export const COST_FACTS = {
	"web/service": {
		sku: "aws.fargate.vcpu-hour",
		unit: "vCPU-hour",
		marginalPrice: "0.0405",
		included: 0,
	},
	kv: {
		sku: "aws.dynamodb.write-request",
		unit: "write-request",
		marginalPrice: "0.00000125",
		included: 25_000_000,
	},
	objectStore: {
		sku: "aws.s3.storage.gb-month",
		unit: "GB-month",
		marginalPrice: "0.0230",
		included: 5,
	},
	"database/postgres": {
		sku: "aws.rds.postgres.instance-hour",
		unit: "instance-hour",
		marginalPrice: "0.0160",
		included: 750,
	},
	queue: {
		sku: "aws.sqs.request",
		unit: "request",
		marginalPrice: "0.0000004",
		included: 1_000_000,
	},
	cache: {
		sku: "aws.elasticache.node-hour",
		unit: "node-hour",
		marginalPrice: "0.0160",
		included: 750,
	},
};

export interface AwsManifestInput {
	providerId?: string;
	regions?: string[];
	ports?: InitialCapabilityPort[];
}

export function publishCapabilityManifest(
	input: AwsManifestInput = {},
): PublishedManifestDocuments {
	const providerId = input.providerId ?? AWS_PROVIDER_ID;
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
			tokenAudience: "sts.amazonaws.com",
			exchange: "sts:AssumeRoleWithWebIdentity",
		},
	});
}

export type { PublishedManifestParseResult } from "@hobo/core";
export { parsePublishedManifest } from "@hobo/core";
