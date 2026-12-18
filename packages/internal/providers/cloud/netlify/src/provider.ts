import type { CapabilityPortKind } from "@hobo/core";
import { bindProviderCapabilities } from "@hobo/core/provider-mapping";
import {
	EQUIVALENCE_CLASSES,
	INITIAL_CAPABILITY_PORTS,
} from "./equivalence.js";
import { PROVIDER_TARGET } from "./options.js";
import { NETLIFY_STATIC_DEPLOY_PRODUCT_ID } from "./resolvers.js";
import type {
	CapabilityManifest,
	CloudProvider,
	CostSignal,
	Outputs,
	ProviderClient,
	ResourcePlan,
} from "./types.js";

export function createNetlifyProvider(): CloudProvider {
	const { capabilities, mappingFor } = bindProviderCapabilities(
		EQUIVALENCE_CLASSES,
		INITIAL_CAPABILITY_PORTS,
		(key): CostSignal => {
			const mapping = EQUIVALENCE_CLASSES[key];

			return {
				currency: "USD",
				sku: `${PROVIDER_TARGET}:${mapping.resourceClass}`,
				unit: "request",
				marginalPrice: "0",
				pricingStatus: "unknown",
			};
		},
	);
	return {
		id: `@hobo/cloud-${PROVIDER_TARGET}`,
		regions: ["global"],
		capabilities,
		realize(plan: ResourcePlan) {
			const mapping = mappingFor(plan.port);
			if (!mapping) {
				throw new Error(`${PROVIDER_TARGET} cannot realize port ${plan.port}`);
			}

			return {
				driver: {
					apiVersion: "hobo.driver-program/v1",
					driver: `${PROVIDER_TARGET}-deploy`,
					resources: [
						{
							name: plan.name,
							type: mapping.resourceClass,
							provider: PROVIDER_TARGET,
						},
					],
				},
			};
		},
		capabilityManifest(): CapabilityManifest {
			return {
				providerId: `@hobo/cloud-${PROVIDER_TARGET}`,
				published: {},
				capabilities: {
					capabilities: capabilities.map((c) => ({
						port: c.port,
						...(c.port === "compute"
							? {
									productId: NETLIFY_STATIC_DEPLOY_PRODUCT_ID,
									profiles: ["web.static/v1", "web.hosted/v1"],
									features: ["http", "static", "edge", "managed"],
									resourceKind: "immutable-deployment",
								}
							: undefined),
					})),
				},
				auth: { exchange: "hobo:brokered-deploy-token", staticSecrets: false },
				cost: { pricingStatus: "unknown", facts: [] },
			};
		},
		client(port: CapabilityPortKind, outputs: Outputs): ProviderClient {
			const mapping = mappingFor(port);
			if (!mapping) throw new Error(`no client for port ${port}`);

			return {
				port,
				resourceClass: mapping.resourceClass,
				providerService: mapping.providerService,
				bindings: outputs,
			};
		},
	};
}
