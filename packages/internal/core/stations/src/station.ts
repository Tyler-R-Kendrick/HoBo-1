import { isJsonObject, isJsonString } from "@hobo/core/json";
import { deepFreeze } from "./capability-coverage.js";
import {
	STATION_CONTRACT_VERSION,
	STATION_SCHEMA_VERSION,
	type Station,
	type StationConfig,
	type StationIsolation,
} from "./types.js";

function requireName(label: string, value: string): void {
	if (!isJsonString(value) || value.length === 0) {
		throw new TypeError(`${label} must be a non-empty string`);
	}
}

export function station(
	name: string,
	config: StationConfig = { isolation: {} },
): Station {
	requireName("station name", name);
	if (!config || !isJsonObject(config)) {
		throw new TypeError("station config must be an object");
	}
	const iso = config.isolation ?? {};
	const isolation: StationIsolation = Object.freeze({
		tenant: iso.tenant ?? name,
		residency: iso.residency ?? "local",
		airgap: iso.airgap === true,
		trustDomain: iso.trustDomain ?? `${name}.hobo.local`,
		...(iso.isolationClass !== undefined
			? { isolationClass: iso.isolationClass }
			: undefined),
	});
	const railRefs = Object.freeze([...(config.rails ?? [])]);
	const capabilities = Object.freeze([...(config.capabilities ?? [])]);
	const metadata = Object.freeze({ ...config.metadata });
	return deepFreeze({
		kind: "station" as const,
		contract: STATION_CONTRACT_VERSION,
		schemaVersion: STATION_SCHEMA_VERSION,
		id: `station:${name}`,
		name,
		isolation,
		status: "open" as const,
		railRefs,
		capabilities,
		metadata,
	});
}
