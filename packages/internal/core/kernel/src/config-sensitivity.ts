import { isJsonObject } from "./json.js";

export const CONFIG_SENSITIVITY = ["public", "internal", "sensitive"] as const;
export type ConfigSensitivity = (typeof CONFIG_SENSITIVITY)[number];

export function sensitivityForField<T>(field: T): ConfigSensitivity {
	if (
		!isJsonObject(field) ||
		"sensitive" in field ||
		!Object.hasOwn(field, "sensitivity")
	) {
		throw new TypeError(
			"config field requires a single sensitivity classification",
		);
	}
	const sensitivity = CONFIG_SENSITIVITY.find(
		(level) => level === field.sensitivity,
	);
	if (!sensitivity)
		throw new TypeError("invalid config field sensitivity classification");
	return sensitivity;
}

export function validateConfigFields<T>(fields: T): void {
	if (!isJsonObject(fields))
		throw new TypeError("config fields must be an object");
	for (const [name, field] of Object.entries(fields)) {
		const sensitivity = sensitivityForField(field);
		if (
			!name ||
			!isJsonObject(field) ||
			field.kind !== "config-field" ||
			!["string", "boolean", "int", "json"].some(
				(type) => type === field.type,
			) ||
			(field.required !== true && field.required !== false) ||
			![
				"bound-resource",
				"provider-federation",
				"camp-value",
				"static-escape",
			].some((source) => source === field.source)
		) {
			throw new TypeError("malformed config field declaration");
		}
		if (sensitivity !== "public" && Object.hasOwn(field, "defaultValue")) {
			throw new TypeError("nonpublic config fields cannot have default values");
		}
	}
}
