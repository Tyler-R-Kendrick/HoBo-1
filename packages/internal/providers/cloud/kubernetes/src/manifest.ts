import {
	type ManifestBundle,
	publishMappedManifest,
} from "@hobo/core/provider-mapping";
import type { InitialCapabilityPort } from "./equivalence.js";
import { EQUIVALENCE_CLASSES } from "./equivalence.js";

export {
	AUTH_SCHEMA,
	CAPABILITIES_SCHEMA,
	COST_SCHEMA,
	MANIFEST_SCHEMA,
} from "@hobo/core";

export const KUBERNETES_PROVIDER_ID = "@hobo/cloud-kubernetes";

export const DEFAULT_REGIONS = ["in-cluster"];

export type PublishedManifestDocuments = ManifestBundle;

// parallel-type-allowed: provider-owned pricing transcription (ADR-0129), not a protobuf message
interface CostFact {
	sku: string;
	unit: string;
	marginalPrice: string;
	included: number;
}

type CostFacts = {
	readonly [K in InitialCapabilityPort]: CostFact;
};

export const COST_FACTS: CostFacts = {
	"web/service": {
		sku: "kubernetes.deployment.pod-hour",
		unit: "pod-hour",
		marginalPrice: "0.0000",
		included: 0,
	},
};

export interface KubernetesManifestInput {
	providerId?: string;
	regions?: string[];
	ports?: InitialCapabilityPort[];
}

export function publishCapabilityManifest(
	input: KubernetesManifestInput = {},
): PublishedManifestDocuments {
	const providerId = input.providerId ?? KUBERNETES_PROVIDER_ID;
	const regions = input.regions ?? DEFAULT_REGIONS;
	const ports = input.ports ?? Object.keys(EQUIVALENCE_CLASSES);
	const declaredPorts = ports as InitialCapabilityPort[];
	return publishMappedManifest({
		providerId,
		regions,
		ports: declaredPorts,
		classes: EQUIVALENCE_CLASSES,
		rates: COST_FACTS,
		transcribedOn: "2026-08-19",
		status: () => "unknown",
		auth: {
			mode: "svid-federation",
			tokenAudience: `spiffe://hobo/providers/${providerId.replace("@hobo/", "")}`,
			exchange: "kubernetes:BoundServiceAccountToken",
		},
	});
}

export type { PublishedManifestParseResult } from "@hobo/core";
export { parsePublishedManifest } from "@hobo/core";
