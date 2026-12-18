import { createResourceRealizer } from "@hobo/core/provider-mapping";
import {
	EQUIVALENCE_CLASSES,
	type InitialCapabilityPort,
} from "./equivalence.js";
import { HOSTINGER_IAC_PROVIDER } from "./iac-program.js";
import { HOSTINGER_PROVIDER_TARGET } from "./options.js";

export type { ProviderBuildSpec as BuildSpec } from "@hobo/core";

const PORT_TO_CLASS = {
	compute: "web/service",
	database: "database/mysql",
} as const satisfies Record<string, InitialCapabilityPort>;

export type RealizablePort = keyof typeof PORT_TO_CLASS;
export function isRealizablePort(port: string): port is RealizablePort {
	return port in PORT_TO_CLASS;
}

export function resolveEquivalence(port: string) {
	if (!isRealizablePort(port)) {
		throw new Error(`hostinger provider cannot realize port ${port}`);
	}
	return EQUIVALENCE_CLASSES[PORT_TO_CLASS[port]];
}

export const {
	mergeOptions: mergeHostingerOptions,
	realizeResourcePlan,
	realizeResourcePlans,
} = createResourceRealizer({
	provider: HOSTINGER_IAC_PROVIDER,
	target: HOSTINGER_PROVIDER_TARGET,
	resolveEquivalence,
	outputs: {
		"hostinger:vps": ["ipv4", "hostname", "binding"],
		"hostinger:mysql-database": ["host", "databaseName", "binding"],
	},
});
