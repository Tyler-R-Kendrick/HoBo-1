import type { CapabilityPortKind } from "@hobo/core";
import { bindProviderCapabilities } from "@hobo/core/provider-mapping";
import {
	VERCEL_QUEUE_PRODUCT_ID,
	VERCEL_SCHEDULE_PRODUCT_ID,
} from "./deployment-component-resolver.js";
import { VERCEL_STATIC_DEPLOY_PRODUCT_ID } from "./deployment-resolver.js";
import {
	EQUIVALENCE_CLASSES,
	INITIAL_CAPABILITY_PORTS,
} from "./equivalence.js";
import { PROVIDER_TARGET } from "./options.js";
import { VERCEL_BLOB_PRODUCT_ID, VERCEL_PROJECT_PRODUCT_ID } from "./slots.js";
import type {
	CapabilityManifest,
	CloudProvider,
	CostSignal,
	Outputs,
	ProviderClient,
	ResourcePlan,
} from "./types.js";

export function createVercelProvider(): CloudProvider {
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
			if (plan.port === "project") {
				throw new Error(
					"Vercel projects must be reconciled through the hosting supervisor and project resolver",
				);
			}
			if (plan.port === "queue" || plan.port === "schedule") {
				throw new Error(
					"Vercel queues and schedules belong to a Git deployment; realize them through the hosting supervisor and deployment-component resolver",
				);
			}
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
									productId: VERCEL_STATIC_DEPLOY_PRODUCT_ID,
									profiles: ["web.static/v1", "web.hosted/v1"],
									features: ["http", "static", "managed"],
									resourceKind: "immutable-deployment",
								}
							: c.port === "project"
								? {
										productId: VERCEL_PROJECT_PRODUCT_ID,
										profiles: ["web.project/v1"],
										features: [...EQUIVALENCE_CLASSES.project.features],
										resourceKind: "project",
									}
								: c.port === "queue"
									? {
											productId: VERCEL_QUEUE_PRODUCT_ID,
											profiles: ["queue.at-least-once/v1", "queue.delay/v1"],
											features: [...EQUIVALENCE_CLASSES.queue.features],
											resourceKind: "deployment-component",
										}
									: c.port === "schedule"
										? {
												productId: VERCEL_SCHEDULE_PRODUCT_ID,
												profiles: ["service.scheduled/v1"],
												features: [...EQUIVALENCE_CLASSES.schedule.features],
												resourceKind: "deployment-component",
											}
										: c.port === "objectStore"
											? {
													productId: VERCEL_BLOB_PRODUCT_ID,
													profiles: ["bucket.object/v1"],
													features: [
														...EQUIVALENCE_CLASSES.objectStore.features,
													],
													resourceKind: "object-store",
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
