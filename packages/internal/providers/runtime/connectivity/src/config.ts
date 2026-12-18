import {
	type ConnectivityConfig as NetworkConfig,
	DEFAULT_CONNECTIVITY_CONFIG as networkDefaults,
	parseConnectivityConfig as parseNetworkConfig,
} from "@hobo/fleet-network";
import {
	isJsonObject,
	type JsonBag,
	type JsonObject,
	type JsonValue,
} from "@hobo/fleet-network/json";

export interface ConnectivityConfig
	extends Omit<NetworkConfig, "overlay" | "policy"> {
	readonly overlay: {
		readonly provider: string;
		readonly magicDnsDomains: readonly string[];
		readonly enableFunnel: boolean;
	};
	readonly policy: {
		readonly engine: "tag-acl" | "opa";
		readonly opaUrl?: string;
	};
}

function adapterConfig(config: NetworkConfig): ConnectivityConfig {
	const engine = config.policy.engine === "opa" ? "opa" : "tag-acl";
	return {
		...config,
		overlay: {
			provider: config.overlay.provider,
			magicDnsDomains: config.overlay.splitDnsDomains,
			enableFunnel: config.overlay.enableGateway,
		},
		policy:
			config.policy.endpointUrl === undefined
				? { engine }
				: { engine, opaUrl: config.policy.endpointUrl },
	};
}

const defaults: NetworkConfig = {
	...networkDefaults,
	overlay: { ...networkDefaults.overlay, provider: "tailscale" },
};
export const DEFAULT_CONNECTIVITY_CONFIG = adapterConfig(defaults);

function objectPart(input: JsonValue | undefined): JsonObject {
	return isJsonObject(input) ? input : {};
}

export function parseConnectivityConfig(raw: JsonValue): ConnectivityConfig {
	if (!isJsonObject(raw)) return DEFAULT_CONNECTIVITY_CONFIG;
	const source = objectPart(raw);
	const overlay: JsonBag = { ...objectPart(source.overlay) };
	if (overlay.magicDnsDomains !== undefined)
		overlay.splitDnsDomains = overlay.magicDnsDomains;
	if (overlay.enableFunnel !== undefined)
		overlay.enableGateway = overlay.enableFunnel;

	const policy: JsonBag = { ...objectPart(source.policy) };
	if (policy.opaUrl !== undefined) policy.endpointUrl = policy.opaUrl;
	return adapterConfig(
		parseNetworkConfig({ ...source, overlay, policy }, defaults),
	);
}
