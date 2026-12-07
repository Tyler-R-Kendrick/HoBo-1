import {
	isJsonBoolean,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
} from "@hobo/core/json";
import type { BrowserStorageRequest, BrowserStorageResponse } from "./types.js";

export function parseBrowserStorageRequest(
	value: JsonValue,
): BrowserStorageRequest {
	if (!value || !isJsonObject(value) || Array.isArray(value)) {
		throw new TypeError("storage request must be an object");
	}
	const source = value as JsonObject;
	if (!isJsonString(source.id) || source.id.length === 0) {
		throw new TypeError("storage request id is required");
	}
	if (!isJsonString(source.op)) {
		throw new TypeError("storage request op is required");
	}
	return value as BrowserStorageRequest;
}

export function isBrowserStorageResponse(
	value: JsonValue,
): value is BrowserStorageResponse {
	if (!value || !isJsonObject(value)) return false;
	const source = value as JsonObject;
	return isJsonString(source.id) && isJsonBoolean(source.ok);
}
