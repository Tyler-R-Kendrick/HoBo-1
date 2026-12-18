import { EnvelopeParseError } from "./errors.js";
import type { JsonValue } from "./json.js";
import { cloneJson, deepFreeze, expectObject } from "./parse-utils.js";

export const CORE_SCHEMA_VERSION = "hobo.core/v1";

export const CORE_API_SNAPSHOT = deepFreeze({
	schemaVersion: CORE_SCHEMA_VERSION,
	packageName: "@hobo/core",
	exports: [
		"CapabilityManifestBundle",
		"Container",
		"EventEnvelope",
		"EventStore",
		"Clock",
		"AppendResult",
		"PortDescriptor",
		"ProviderPort",
		"RuntimePort",
		"parseEventEnvelope",
		"createEventEnvelope",
		"toCloudEvent",
		"fromCloudEvent",
		"parseCapabilityManifestBundle",
		"createPortDescriptor",
		"createContainer",
		"assertCoreApiSnapshot",
		"validatePublicTypeSurface",
		"CORE_API_SNAPSHOT",
		"CoreParseError",
		"EnvelopeParseError",
		"ManifestParseError",
		"PortDescriptorParseError",
		"CapabilityDeniedError",
		"CapabilityParseError",
		"CapabilityGrant",
		"CapabilityUsageResult",
		"GrantEvaluation",
		"inferCapabilityUsage",
		"evaluateCapabilityGrants",
		"parseCapabilityGrant",
		"TrafficRoutingPort",
		"RoutingPlan",
		"parseRoutingPlan",
		"parseTrafficRoutingPlanRecord",
		"toTrafficRoutingPlanRecord",
		"TrafficRoutingParseError",
		"TEMPORARY_ENVIRONMENT_STATION_SCHEMA",
		"TEMPORARY_STATION_TTL_MS",
		"TemporaryEnvironmentStationResult",
		"assertTemporaryEnvironmentStationResult",
		"temporaryStationToAnonymousSessionView",
		"CloudProvider",
		"CapabilityPortKind",
		"ActorHost",
		"ActorLease",
		"createExtensionRegistry",
		"parseExtensionPointId",
		"ExtensionRegistryError",
		"PLUGIN_MANIFEST_SCHEMA",
		"parsePluginManifest",
		"parsePluginPackageJson",
		"PluginManifestParseError",
	],
});

export interface PublicTypeSurfaceResult {
	ok: boolean;
	errors: string[];
}

export function assertCoreApiSnapshot(
	snapshot: JsonValue,
): typeof CORE_API_SNAPSHOT {
	const source = expectObject(snapshot, "API snapshot", EnvelopeParseError);
	const expected = JSON.stringify(CORE_API_SNAPSHOT.exports);
	const actual = JSON.stringify(source.exports);
	if (
		source.schemaVersion !== CORE_API_SNAPSHOT.schemaVersion ||
		actual !== expected
	) {
		throw new Error(
			"public API snapshot drift: update snapshot deliberately with a breaking-change note",
		);
	}
	return deepFreeze(cloneJson(source)) as typeof CORE_API_SNAPSHOT;
}

export function validatePublicTypeSurface(
	declarationText: JsonValue,
	providerNames: readonly string[] = [],
): PublicTypeSurfaceResult {
	const errors: string[] = [];
	const text = String(declarationText ?? "");
	const symbols = text.match(/[$A-Za-z_][$A-Za-z_0-9]*/gu) ?? [];
	const prefixes = providerNames
		.map((name) => name.toLowerCase())
		.filter(Boolean);
	if (
		symbols.some((symbol) =>
			prefixes.some((prefix) => symbol.toLowerCase().startsWith(prefix)),
		) ||
		/\bfrom\s+["'](?:@[^"']+|[^."'][^"']*)["']/u.test(text)
	) {
		errors.push(
			"provider-specific symbol leak in @hobo/core public type surface",
		);
	}
	for (const forbidden of [
		"accessKeyId",
		"secretAccessKey",
		"subscriptionId",
		"serviceAccountJson",
	]) {
		if (text.includes(forbidden)) {
			errors.push(`provider credential field leak: ${forbidden}`);
		}
	}
	for (const exported of CORE_API_SNAPSHOT.exports) {
		if (!text.includes(exported)) {
			errors.push(`missing public export declaration: ${exported}`);
		}
	}
	return { ok: errors.length === 0, errors };
}
