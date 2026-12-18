import type {
	DnsManagedBy,
	OverlayProviderKind,
	PublicDnsConfig,
} from "@hobo/core";
import {
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
} from "@hobo/core/json";

export interface ConnectivityConfig {
	readonly overlay: {
		readonly provider: OverlayProviderKind;
		readonly splitDnsDomains: readonly string[];
		readonly enableGateway: boolean;
	};
	readonly dns: {
		readonly public: PublicDnsConfig;
	};
	readonly naming: {
		readonly multiTenant: boolean;
		readonly defaultEnv: string;
		readonly localTld: string;
		readonly overlayTld: string;
	};
	readonly metering: {
		readonly enabled: boolean;
		readonly sinks: readonly ("memory" | "log" | "billing")[];
	};
	readonly tenancy: {
		readonly defaultIsolationMode:
			| "soft"
			| "hard-overlay"
			| "hard-control-plane";
	};
	readonly policy: {
		readonly engine: string;
		readonly endpointUrl?: string;
	};
}

export const DEFAULT_CONNECTIVITY_CONFIG: ConnectivityConfig = {
	overlay: {
		provider: "none",
		splitDnsDomains: ["hobo.test", "hobo.internal"],
		enableGateway: true,
	},
	dns: {
		public: {
			managedBy: "none",
			provider: "none",
		},
	},
	naming: {
		multiTenant: false,
		defaultEnv: "prod",
		localTld: "localhost",
		overlayTld: "test",
	},
	metering: {
		enabled: true,
		sinks: ["memory", "billing"],
	},
	tenancy: {
		defaultIsolationMode: "soft",
	},
	policy: {
		engine: "tag-acl",
	},
};

export function parseConnectivityConfig(
	raw: JsonValue,
	defaults: ConnectivityConfig = DEFAULT_CONNECTIVITY_CONFIG,
): ConnectivityConfig {
	if (raw === null || raw === undefined || !isJsonObject(raw)) {
		return defaults;
	}
	// SAFETY: assertion required at this I/O or test boundary.
	const obj = raw as JsonObject;
	// SAFETY: assertion required at this I/O or test boundary.
	const overlay = (obj.overlay ?? {}) as JsonObject;
	// SAFETY: assertion required at this I/O or test boundary.
	const dns = (obj.dns ?? {}) as JsonObject;
	// SAFETY: assertion required at this I/O or test boundary.
	const dnsPublic = (dns.public ?? {}) as JsonObject;
	// SAFETY: assertion required at this I/O or test boundary.
	const naming = (obj.naming ?? {}) as JsonObject;
	// SAFETY: assertion required at this I/O or test boundary.
	const metering = (obj.metering ?? {}) as JsonObject;
	// SAFETY: assertion required at this I/O or test boundary.
	const tenancy = (obj.tenancy ?? {}) as JsonObject;
	// SAFETY: assertion required at this I/O or test boundary.
	const policy = (obj.policy ?? {}) as JsonObject;

	const managedBy = parseManagedBy(dnsPublic.managedBy);
	const provider = providerId(dnsPublic.provider, defaults.dns.public.provider);
	const overlayProvider = providerId(
		overlay.provider,
		defaults.overlay.provider,
	);

	return {
		overlay: {
			provider: overlayProvider,
			splitDnsDomains: Array.isArray(overlay.splitDnsDomains)
				? // SAFETY: assertion required at this I/O or test boundary.
					overlay.splitDnsDomains.filter((s): s is string => isJsonString(s))
				: defaults.overlay.splitDnsDomains,
			enableGateway: overlay.enableGateway !== false,
		},
		dns: {
			public: {
				managedBy,
				provider,
				...(isJsonString(dnsPublic.zone)
					? { zone: dnsPublic.zone }
					: undefined),
				...(dnsPublic.credentials &&
				isJsonObject(dnsPublic.credentials) &&
				dnsPublic.credentials !== null
					? {
							credentials: Object.fromEntries(
								Object.entries(
									// SAFETY: assertion required at this I/O or test boundary.
									dnsPublic.credentials as JsonObject,
								).filter((entry): entry is [string, string] =>
									isJsonString(entry[1]),
								),
							),
						}
					: undefined),
				...(Array.isArray(dnsPublic.allowedGatewaySuffixes)
					? {
							allowedGatewaySuffixes: dnsPublic.allowedGatewaySuffixes.filter(
								(s): s is string => isJsonString(s),
							),
						}
					: undefined),
			},
		},
		naming: {
			multiTenant: naming.multiTenant === true,
			defaultEnv: isJsonString(naming.defaultEnv) ? naming.defaultEnv : "prod",
			localTld: isJsonString(naming.localTld) ? naming.localTld : "localhost",
			overlayTld: isJsonString(naming.overlayTld) ? naming.overlayTld : "test",
		},
		metering: {
			enabled: metering.enabled !== false,
			sinks: Array.isArray(metering.sinks)
				? // SAFETY: assertion required at this I/O or test boundary.
					metering.sinks.filter(
						(s): s is "memory" | "log" | "billing" =>
							s === "memory" || s === "log" || s === "billing",
					)
				: ["memory", "billing"],
		},
		tenancy: {
			defaultIsolationMode:
				tenancy.defaultIsolationMode === "hard-overlay" ||
				tenancy.defaultIsolationMode === "hard-control-plane"
					? tenancy.defaultIsolationMode
					: "soft",
		},
		policy: {
			engine: providerId(policy.engine, defaults.policy.engine),
			...(isJsonString(policy.endpointUrl)
				? { endpointUrl: policy.endpointUrl }
				: undefined),
		},
	};
}

function parseManagedBy(raw: JsonValue | undefined): DnsManagedBy {
	if (raw === "hobo" || raw === "cloud-provider" || raw === "none") return raw;
	return "none";
}

function providerId(raw: JsonValue | undefined, fallback: string): string {
	return isJsonString(raw) && raw.trim().length > 0 ? raw : fallback;
}
