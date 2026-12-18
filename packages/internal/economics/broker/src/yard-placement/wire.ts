import { Buffer } from "node:buffer";
import {
	fromBinary,
	fromJsonString,
	toBinary,
	toJson,
} from "@bufbuild/protobuf";
import {
	cloneAsJson,
	isJsonObject,
	type JsonValue,
	parseJsonValue,
} from "@hobo/core/json";
import { parseBindleDeploymentRequest as parseWireRequest } from "../_generated/cue/broker/parse.js";
import { BindleDeploymentRequestSchema } from "../_generated/yard_placement_pb.js";
import {
	deploymentRequestFromWire,
	parseBindleDeploymentRequest,
} from "./request-boundary.js";
import {
	type BindleDeploymentRequest,
	type CampLayout,
	contentHashOf,
} from "./types.js";

const YARD_LAYOUT_FIELD = "requestedShape";
const WIRE_LAYOUT_FIELD = "requested_shape";

const SORTED_LISTS = new Set([
	"regions",
	"require",
	"prefer",
	"residency",
	"isolation",
	"network",
	"component_hosts",
	"runtimes",
	"runtime_requirements",
]);

function labelEntries(labels: Readonly<Record<string, string>>) {
	return Object.entries(labels).map(([key, value]) => ({ key, value }));
}

function wireCampLayout(layout: CampLayout) {
	const { labels, ...rest } = layout;
	return { ...rest, canonicalLabels: labelEntries(labels) };
}

function canonicalLists(value: JsonValue): boolean {
	if (Array.isArray(value)) return value.every(canonicalLists);
	if (!isJsonObject(value)) return true;
	return Object.entries(value).every(([key, entry]) => {
		if (SORTED_LISTS.has(key) && Array.isArray(entry)) {
			const sorted = [...new Set(entry.map(String))].sort();
			if (sorted.length !== entry.length) return false;
			if (sorted.some((item, index) => item !== entry[index])) return false;
		}
		return canonicalLists(entry);
	});
}

export function encodeBindleDeploymentRequest(
	request: BindleDeploymentRequest,
): Uint8Array {
	const normalized = parseBindleDeploymentRequest(cloneAsJson(request));
	if (contentHashOf(request) !== contentHashOf(normalized))
		throw new TypeError("deployment request must be canonical");
	const { yard, bindleRequirements, camp, ...rest } = normalized;
	const { requestedLayout, ...yardFields } = yard;
	const { labels, properties, camps, ...layoutFields } = requestedLayout;
	const { labels: bindleLabels, ...requirementFields } = bindleRequirements;
	const message = fromJsonString(
		BindleDeploymentRequestSchema,
		JSON.stringify({
			...rest,
			yard: {
				...yardFields,
				[YARD_LAYOUT_FIELD]: {
					...layoutFields,
					canonicalLabels: labelEntries(labels),
					propertiesJson: JSON.stringify(properties),
					camps: camps.map(wireCampLayout),
				},
			},
			bindleRequirements: {
				...requirementFields,
				canonicalLabels: labelEntries(bindleLabels),
			},
			...(camp
				? { camp: { ...camp, layout: wireCampLayout(camp.layout) } }
				: undefined),
			requestDigest: contentHashOf(normalized),
		}),
	);
	const bytes = toBinary(BindleDeploymentRequestSchema, message);
	decodeBindleDeploymentRequest(bytes);
	return bytes;
}

export function decodeBindleDeploymentRequest(
	bytes: Uint8Array,
): BindleDeploymentRequest {
	const message = fromBinary(BindleDeploymentRequestSchema, bytes);
	const withUnknown = toBinary(BindleDeploymentRequestSchema, message);
	const withoutUnknown = toBinary(BindleDeploymentRequestSchema, message, {
		writeUnknownFields: false,
	});
	if (!Buffer.from(withUnknown).equals(Buffer.from(withoutUnknown)))
		throw new TypeError("unknown deployment request fields");
	const json = toJson(BindleDeploymentRequestSchema, message, {
		alwaysEmitImplicit: true,
		useProtoFieldName: true,
	});
	const wire = parseWireRequest(json);
	const propertiesJson = wire.yard[WIRE_LAYOUT_FIELD].properties_json;
	const properties = parseJsonValue(propertiesJson);
	if (
		!isJsonObject(properties) ||
		JSON.stringify(properties) !== propertiesJson
	)
		throw new TypeError(
			"placement properties must be canonical JSON object text",
		);
	const request = deploymentRequestFromWire(wire);
	if (!canonicalLists(json) || contentHashOf(request) !== wire.request_digest)
		throw new TypeError(
			"deployment request digest mismatch or noncanonical fields",
		);
	return request;
}
