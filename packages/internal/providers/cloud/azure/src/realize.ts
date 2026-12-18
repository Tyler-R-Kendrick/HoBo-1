import { createResourceRealizer } from "@hobo/core/provider-mapping";
import {
	EQUIVALENCE_CLASSES,
	type InitialCapabilityPort,
} from "./equivalence.js";
import { AZURE_IAC_PROVIDER } from "./iac-program.js";
import { AZURE_PROVIDER_TARGET } from "./options.js";

export type { ProviderBuildSpec as BuildSpec } from "@hobo/core";

const PORT_TO_CLASS = {
	compute: "web/service",
	kv: "kv",
	objectStore: "objectStore",
	database: "database/postgres",
	queue: "queue",
	cache: "cache",
} as const satisfies Record<string, InitialCapabilityPort>;

export type RealizablePort = keyof typeof PORT_TO_CLASS;
export function isRealizablePort(port: string): port is RealizablePort {
	return port in PORT_TO_CLASS;
}

export function resolveEquivalence(port: string) {
	if (!isRealizablePort(port)) {
		throw new Error(`azure provider cannot realize port ${port}`);
	}
	return EQUIVALENCE_CLASSES[PORT_TO_CLASS[port]];
}

export const {
	mergeOptions: mergeAzureOptions,
	realizeResourcePlan,
	realizeResourcePlans,
} = createResourceRealizer({
	provider: AZURE_IAC_PROVIDER,
	target: AZURE_PROVIDER_TARGET,
	resolveEquivalence,
	outputs: {
		"azure:container-app": ["url", "fqdn", "binding"],
		"azure:cosmos-table": ["tableName", "endpoint", "binding"],
		"azure:storage-blob-container": ["containerName", "endpoint", "binding"],
		"azure:postgres-flexible-server": [
			"endpoint",
			"connectionString",
			"binding",
		],
		"azure:servicebus-queue": ["queueName", "namespaceEndpoint", "binding"],
		"azure:cache-redis": ["endpoint", "port", "binding"],
	},
});
