import { isJsonObject, type JsonObject } from "@hobo/core/json";

export * from "@hobo/core/json";

export function isPlainObject<T>(value: T): value is T & JsonObject {
	return value !== null && isJsonObject(value) && !Array.isArray(value);
}

export function messageOf<T>(error: T): string {
	return error instanceof Error ? error.message : String(error);
}
