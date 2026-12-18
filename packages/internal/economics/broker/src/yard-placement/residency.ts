import { parseDataClassification, parseJurisdictionId } from "@hobo/core";
import { isJsonObject, isJsonString, type JsonValue } from "@hobo/core/json";
import { parseYardLayout, type RequestedYardLayout } from "./types.js";

export function parseYardResidencyTag(entry: JsonValue | undefined) {
	if (!isJsonString(entry))
		throw new TypeError("residency tag must be a string");
	const separator = entry.indexOf(":");
	if (separator !== -1) parseDataClassification(entry.slice(0, separator));
	return parseJurisdictionId(
		separator === -1 ? entry : entry.slice(separator + 1),
	);
}

export function parseRequestedYardLayout(
	input: JsonValue | undefined,
): RequestedYardLayout {
	const residency =
		isJsonObject(input) && !Array.isArray(input) ? input.residency : undefined;
	if (Array.isArray(residency)) {
		for (const entry of residency) {
			try {
				parseYardResidencyTag(entry);
			} catch {
				throw new TypeError(
					`yard requestedLayout.residency contains an invalid tag: ${String(entry)}`,
				);
			}
		}
	}
	return parseYardLayout(input) as RequestedYardLayout;
}
