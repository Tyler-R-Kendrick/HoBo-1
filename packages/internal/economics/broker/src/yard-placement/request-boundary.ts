import { CueConstraintError } from "@hobo/core/cue";
import {
	cloneAsJson,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
	parseJsonValue,
} from "@hobo/core/json";
import {
	checkBindleDeploymentRequest,
	type ParsedBindleDeploymentRequest,
} from "../_generated/cue/broker/parse.js";
import type {
	CampPlacementLayout,
	PlacementLabelEntry,
} from "../_generated/cue/broker/types.js";
import { isValidYardObjective } from "./matching.js";
import { parseRequestedYardLayout } from "./residency.js";
import {
	type BindleDeploymentRequest,
	type CampLayout,
	type ContentHash,
	contentHashOf,
} from "./types.js";

const YARD_LAYOUT_KEY = "requested_shape";

const RENAMED = new Map([["requestedLayout", YARD_LAYOUT_KEY]]);

function wireKey(key: string): string {
	if (key.includes("_")) return `unexpected:${key}`;
	return (
		RENAMED.get(key) ?? key.replace(/[A-Z]/g, (c) => `_${c.toLowerCase()}`)
	);
}

function fieldsOf(value: JsonObject): Record<string, JsonValue> {
	return Object.fromEntries(Object.entries(value));
}

function wireEntry(key: string, entry: JsonValue): [string, JsonValue] {
	if (key === "labels" && isJsonObject(entry))
		return [
			"canonical_labels",
			Object.entries(entry).map(([k, v]) => ({ key: k, value: v ?? null })),
		];
	if (key === "properties" && isJsonObject(entry))
		return ["properties_json", JSON.stringify(entry)];
	return [wireKey(key), wireJson(entry)];
}

function wireJson(value: JsonValue): JsonValue {
	if (Array.isArray(value)) return value.map(wireJson);
	if (!isJsonObject(value)) return value;
	return Object.fromEntries(
		Object.entries(value)
			.filter(([, entry]) => entry !== undefined)
			.map(([key, entry]) => wireEntry(key, entry)),
	);
}

function isContentHash(value: JsonValue | undefined): value is ContentHash {
	return isJsonString(value) && value.startsWith("sha256:");
}

function asHash(value: JsonValue | undefined): ContentHash {
	return isContentHash(value) ? value : contentHashOf(value ?? null);
}

function withLayoutDefaults(layout: JsonValue | undefined): JsonValue {
	if (layout === undefined)
		return { regions: [], require: [], prefer: [], properties: {} };
	if (!isJsonObject(layout)) return layout;
	return {
		regions: [],
		require: [],
		prefer: [],
		properties: {},
		...fieldsOf(layout),
	};
}

function orDefault(
	value: JsonValue | undefined,
	fallback: JsonValue,
): JsonValue {
	return value === undefined ? fallback : value;
}

function withDefaults(raw: JsonObject): JsonObject {
	const yard = raw.yard;
	const camp = raw.camp;
	return {
		...fieldsOf(raw),
		manifestHash: asHash(raw.manifestHash),
		bindleRequirements: orDefault(raw.bindleRequirements, {}),
		...(isJsonObject(yard)
			? {
					yard: {
						...fieldsOf(yard),
						requestId:
							yard.requestId ??
							(isJsonString(raw.requestId)
								? `yard-req-${raw.requestId}`
								: null),
						selectionMode: orDefault(yard.selectionMode, "compatible"),
						requestedLayout: withLayoutDefaults(yard.requestedLayout),
						bindleManifestHash: asHash(
							yard.bindleManifestHash ?? raw.manifestHash,
						),
						bindleRequirementsHash: asHash(
							yard.bindleRequirementsHash ??
								contentHashOf(orDefault(raw.bindleRequirements, {})),
						),
						allowGenerationRequested: orDefault(
							yard.allowGenerationRequested,
							false,
						),
					},
				}
			: undefined),
		...(isJsonObject(camp)
			? {
					camp: {
						...fieldsOf(camp),
						selectionMode: orDefault(camp.selectionMode, "compatible"),
						layout: orDefault(camp.layout, {}),
					},
				}
			: undefined),
	};
}

function readLabels(
	entries: readonly PlacementLabelEntry[] | undefined,
): Readonly<Record<string, string>> {
	const labels = new Map<string, string>();
	for (const { key, value } of entries ?? []) {
		if (labels.has(key)) throw new TypeError("duplicate placement label");
		labels.set(key, value);
	}
	return Object.freeze(
		Object.fromEntries(
			[...labels].sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0)),
		),
	);
}

function sortedSet(values: readonly string[] | undefined): readonly string[] {
	return Object.freeze([...new Set(values ?? [])].sort());
}

function sortedObject(value: JsonObject): Readonly<Record<string, JsonValue>> {
	return Object.freeze(
		Object.fromEntries(
			Object.entries(value)
				.sort(([a], [b]) => (a < b ? -1 : a > b ? 1 : 0))
				.map(([key, entry]) => [key, sortedJson(entry)]),
		),
	);
}

function sortedJson(value: JsonValue): JsonValue {
	if (Array.isArray(value)) return value.map(sortedJson);
	return isJsonObject(value) ? sortedObject(value) : value;
}

function campLayout(layout: CampPlacementLayout | undefined): CampLayout {
	return Object.freeze({
		...(layout?.id !== undefined ? { id: layout.id } : undefined),
		...(layout?.env !== undefined ? { env: layout.env } : undefined),
		...(layout?.env_type !== undefined
			? { envType: layout.env_type }
			: undefined),
		require: sortedSet(layout?.require),
		prefer: sortedSet(layout?.prefer),
		labels: readLabels(layout?.canonical_labels),
		runtimeRequirements: sortedSet(layout?.runtime_requirements),
	});
}

export function deploymentRequestFromWire(
	wire: ParsedBindleDeploymentRequest,
): BindleDeploymentRequest {
	const layout = wire.yard[YARD_LAYOUT_KEY];
	const resourceIds = new Set<string>();
	for (const resource of wire.resources ?? []) {
		if (resourceIds.has(resource.resource_id))
			throw new TypeError(
				`duplicate resource identity ${resource.resource_id}`,
			);
		resourceIds.add(resource.resource_id);
	}
	const properties = parseJsonValue(layout.properties_json);
	if (!isJsonObject(properties))
		throw new TypeError("placement properties must be a JSON object");
	const requirements = wire.bindle_requirements;
	return Object.freeze({
		schemaVersion: wire.schema_version,
		requestId: wire.request_id,
		bindleName: wire.bindle_name,
		manifestHash: asHash(wire.manifest_hash),
		bindleRequirements: Object.freeze({
			require: sortedSet(requirements?.require),
			prefer: sortedSet(requirements?.prefer),
			runtimes: sortedSet(requirements?.runtimes),
			labels: readLabels(requirements?.canonical_labels),
		}),
		yard: Object.freeze({
			requestId: wire.yard.request_id,
			selectionMode: wire.yard.selection_mode,
			...(wire.yard.requested_yard_id !== undefined
				? { requestedYardId: wire.yard.requested_yard_id }
				: undefined),
			requestedLayout: parseRequestedYardLayout(
				cloneAsJson({
					...(layout.provider_id
						? { providerId: layout.provider_id }
						: undefined),
					...(layout.runtime_id ? { runtimeId: layout.runtime_id } : undefined),
					regions: sortedSet(layout.regions),
					require: sortedSet(layout.require),
					prefer: sortedSet(layout.prefer),
					residency: sortedSet(layout.residency),
					isolation: sortedSet(layout.isolation),
					network: sortedSet(layout.network),
					componentHosts: sortedSet(layout.component_hosts),
					labels: readLabels(layout.canonical_labels),
					properties: sortedObject(properties),
					camps: Object.freeze((layout.camps ?? []).map(campLayout)),
				}),
			),
			bindleManifestHash: asHash(wire.yard.bindle_manifest_hash),
			bindleRequirementsHash: asHash(wire.yard.bindle_requirements_hash),
			allowGenerationRequested: wire.yard.allow_generation_requested,
		}),
		...(wire.camp
			? {
					camp: Object.freeze({
						selectionMode: wire.camp.selection_mode,
						...(wire.camp.camp_id !== undefined
							? { campId: wire.camp.camp_id }
							: undefined),
						layout: campLayout(wire.camp.layout),
					}),
				}
			: undefined),
		objective: wire.objective,
		spendEstimateUsd: wire.spend_estimate_usd,
		ownerTenantId: wire.owner_tenant_id,
		resources: Object.freeze(
			(wire.resources ?? []).map((resource) =>
				Object.freeze({
					resourceId: resource.resource_id,
					port: resource.port,
					features: Object.freeze([...(resource.features ?? [])]),
					...(resource.region !== undefined
						? { region: resource.region }
						: undefined),
				}),
			),
		),
	});
}

export function parseBindleDeploymentRequest(
	input: JsonValue | undefined,
): BindleDeploymentRequest {
	if (!isJsonObject(input))
		throw new TypeError("bindle deployment request must be an object");
	if ("provider" in input || "providerId" in input) {
		throw Object.assign(
			new Error(
				"bindle-provider-selection-forbidden: provider belongs on Yard placement request",
			),
			{ code: "bindle-provider-selection-forbidden" },
		);
	}
	if (
		input.objective !== undefined &&
		(!isJsonString(input.objective) || !isValidYardObjective(input.objective))
	)
		throw new TypeError(
			"objective must be a nonempty string of at most 128 UTF-16 code units",
		);
	const raw = withDefaults(input);
	const wire = wireJson({ ...raw, requestDigest: contentHashOf(raw) });
	const checked = checkBindleDeploymentRequest(wire);
	if (!checked.ok)
		throw new CueConstraintError("BindleDeploymentRequest", checked.violations);
	return deploymentRequestFromWire(checked.value);
}
