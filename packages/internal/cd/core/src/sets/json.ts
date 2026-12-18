import type { JsonObject, JsonValue } from "@hobo/core";

const tagOf = Object.prototype.toString;

export function isJsonObject<T>(value: T): value is T & JsonObject {
	return (
		value !== null &&
		value !== undefined &&
		!Array.isArray(value) &&
		tagOf.call(value) === "[object Object]"
	);
}

export function isText<T>(value: T): value is T & string {
	return tagOf.call(value) === "[object String]";
}

export function isTextList<T>(value: T): value is T & string[] {
	return Array.isArray(value) && value.every((item) => isText(item));
}

export function isFlag<T>(value: T): value is T & boolean {
	return value === true || value === false;
}

export function isNumber<T>(value: T): value is T & number {
	return tagOf.call(value) === "[object Number]";
}

export function toJsonValue<T>(value: T): JsonValue {
	return JSON.parse(JSON.stringify(value ?? null)) as JsonValue;
}

export function member<T>(value: T, key: string): JsonValue | undefined {
	return isJsonObject(value) && Object.hasOwn(value, key)
		? value[key]
		: undefined;
}

export function textMember<T>(value: T, key: string): string | undefined {
	const found = member(value, key);
	return isText(found) && found !== "" ? found : undefined;
}

export function sortDeep(value: JsonValue): JsonValue {
	if (Array.isArray(value)) return value.map(sortDeep);
	if (isJsonObject(value)) {
		const entries: [string, JsonValue][] = [];
		for (const key of Object.keys(value).sort()) {
			const child = Object.hasOwn(value, key) ? value[key] : undefined;
			if (child !== undefined) entries.push([key, sortDeep(child)]);
		}
		return Object.fromEntries(entries);
	}
	return value;
}

export function canonicalJson<T>(value: T): string {
	return JSON.stringify(sortDeep(toJsonValue(value)));
}
