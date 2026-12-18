import { createResourceRealizer } from "@hobo/core/provider-mapping";
import {
	EQUIVALENCE_CLASSES,
	type InitialCapabilityPort,
} from "./equivalence.js";
import { GCP_IAC_PROVIDER } from "./iac-program.js";
import { GCP_PROVIDER_TARGET } from "./options.js";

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
		throw new Error(`gcp provider cannot realize port ${port}`);
	}
	return EQUIVALENCE_CLASSES[PORT_TO_CLASS[port]];
}

export const {
	mergeOptions: mergeGcpOptions,
	realizeResourcePlan,
	realizeResourcePlans,
} = createResourceRealizer({
	provider: GCP_IAC_PROVIDER,
	target: GCP_PROVIDER_TARGET,
	resolveEquivalence,
	outputs: {
		"gcp:cloud-run-service": ["url", "serviceName", "binding"],
		"gcp:firestore-database": ["databaseName", "endpoint", "binding"],
		"gcp:gcs-bucket": ["bucketName", "endpoint", "binding"],
		"gcp:cloud-sql-postgres": ["endpoint", "connectionString", "binding"],
		"gcp:pubsub-topic": ["topicName", "subscriptionName", "binding"],
		"gcp:memorystore-redis": ["endpoint", "port", "binding"],
	},
});
