import { createResourceRealizer } from "@hobo/core/provider-mapping";
import {
	EQUIVALENCE_CLASSES,
	type InitialCapabilityPort,
} from "./equivalence.js";
import { HETZNER_IAC_PROVIDER } from "./iac-program.js";
import { HETZNER_PROVIDER_TARGET } from "./options.js";

export type { ProviderBuildSpec as BuildSpec } from "@hobo/core";

const PORT_TO_CLASS = {
	compute: "web/service",
	objectStore: "objectStore",
} as const satisfies Record<string, InitialCapabilityPort>;

export type RealizablePort = keyof typeof PORT_TO_CLASS;
export function isRealizablePort(port: string): port is RealizablePort {
	return port in PORT_TO_CLASS;
}

export function resolveEquivalence(port: string) {
	if (!isRealizablePort(port)) {
		throw new Error(`hetzner provider cannot realize port ${port}`);
	}
	return EQUIVALENCE_CLASSES[PORT_TO_CLASS[port]];
}

export const {
	mergeOptions: mergeHetznerOptions,
	realizeResourcePlan,
	realizeResourcePlans,
} = createResourceRealizer({
	provider: HETZNER_IAC_PROVIDER,
	target: HETZNER_PROVIDER_TARGET,
	resolveEquivalence,
	outputs: {
		"hetzner:cloud-server": ["ipv4", "serverId", "binding"],
		"hetzner:object-storage-bucket": ["bucketName", "endpoint", "binding"],
	},
});
