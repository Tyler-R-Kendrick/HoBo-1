import type { CapabilityPortKind } from "@hobo/core";
import { bindProviderCapabilities } from "@hobo/core/provider-mapping";
import {
	EQUIVALENCE_CLASSES,
	INITIAL_CAPABILITY_PORTS,
} from "./equivalence.js";
import { PROVIDER_TARGET } from "./options.js";
import {
	parseWebernetesBindings,
	parseWebernetesPort,
	parseWebernetesResourcePlan,
} from "./parse.js";
import type {
	CapabilityManifest,
	CloudProvider,
	CostSignal,
	Outputs,
	ProviderClient,
	ResourcePlan,
} from "./types.js";

export function createWebernetesProvider(): CloudProvider {
	const { capabilities, mappingFor } = bindProviderCapabilities(
		EQUIVALENCE_CLASSES,
		INITIAL_CAPABILITY_PORTS,
		(key): CostSignal => {
			const mapping = EQUIVALENCE_CLASSES[key];

			return {
				currency: "USD",
				sku: mapping.resourceClass,
				unit: "request",
				marginalPrice: "0",
				pricingStatus: "verified-zero",
			};
		},
	);
	return {
		id: `@hobo/cloud-${PROVIDER_TARGET}`,
		regions: ["global"],
		capabilities,
		realize(plan: ResourcePlan) {
			const parsed = parseWebernetesResourcePlan({
				name: plan.name,
				port: plan.port,
				...(plan.require === undefined ? undefined : { require: plan.require }),
				...(plan.prefer === undefined ? undefined : { prefer: plan.prefer }),
			});
			const mapping = mappingFor(parsed.port);
			if (!mapping) throw new Error(`No mapping for ${parsed.port}`);
			return {
				driver: {
					apiVersion: "hobo.driver-program/v1",
					driver: `${PROVIDER_TARGET}-deploy`,
					resources: [
						{
							name: parsed.name,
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
					capabilities: capabilities.map((c) => ({ port: c.port })),
				},
				auth: { exchange: "hobo:brokered-deploy-token", staticSecrets: false },
				cost: { facts: [] },
			};
		},
		client(port: CapabilityPortKind, outputs: Outputs): ProviderClient {
			const parsedPort = parseWebernetesPort(port);
			const mapping = mappingFor(parsedPort);
			if (!mapping) throw new Error(`No mapping for ${parsedPort}`);
			return {
				port: parsedPort,
				resourceClass: mapping.resourceClass,
				providerService: mapping.providerService,
				bindings: parseWebernetesBindings(outputs),
			};
		},
	};
}
