import { createResourceRealizer } from "@hobo/core/provider-mapping";
import {
	EQUIVALENCE_CLASSES,
	type InitialCapabilityPort,
} from "./equivalence.js";
import { DIGITALOCEAN_IAC_PROVIDER } from "./iac-program.js";
import { DIGITALOCEAN_PROVIDER_TARGET } from "./options.js";

export type { ProviderBuildSpec as BuildSpec } from "@hobo/core";

const PORT_TO_CLASS = {
	compute: "web/service",
	objectStore: "objectStore",
	database: "database/postgres",
	cache: "cache",
} as const satisfies Record<string, InitialCapabilityPort>;

export type RealizablePort = keyof typeof PORT_TO_CLASS;
export function isRealizablePort(port: string): port is RealizablePort {
	return port in PORT_TO_CLASS;
}

export function resolveEquivalence(port: string) {
	if (!isRealizablePort(port)) {
		throw new Error(`digitalocean provider cannot realize port ${port}`);
	}
	return EQUIVALENCE_CLASSES[PORT_TO_CLASS[port]];
}

export const {
	mergeOptions: mergeDigitalOceanOptions,
	realizeResourcePlan,
	realizeResourcePlans,
} = createResourceRealizer({
	provider: DIGITALOCEAN_IAC_PROVIDER,
	target: DIGITALOCEAN_PROVIDER_TARGET,
	resolveEquivalence,
	outputs: {
		"digitalocean:app-platform-service": ["url", "appId", "binding"],
		"digitalocean:spaces-bucket": ["bucketName", "endpoint", "binding"],
		"digitalocean:managed-postgres": ["host", "connectionString", "binding"],
		"digitalocean:managed-valkey": ["host", "port", "binding"],
	},
});
