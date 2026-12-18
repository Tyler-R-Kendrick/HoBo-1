import type { JsonObject, JsonValue } from "./json.js";
import * as json from "./json.js";

export function isJsonString(value: JsonValue | undefined): value is string {
	return json.isJsonString(value);
}

export function isJsonNumber(value: JsonValue | undefined): value is number {
	return json.isJsonNumber(value);
}

export function isJsonBoolean(value: JsonValue | undefined): value is boolean {
	return json.isJsonBoolean(value);
}

export function isJsonObject(
	value: JsonValue | undefined,
): value is JsonObject {
	return json.isJsonObject(value);
}

export function isJsonArray(
	value: JsonValue | undefined,
): value is JsonValue[] {
	return json.isJsonArray(value);
}
