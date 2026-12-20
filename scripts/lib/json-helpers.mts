export type JsonValue =
	| null
	| boolean
	| number
	| string
	| readonly JsonValue[]
	| JsonObject;

export interface JsonObject {
	readonly [key: string]: JsonValue;
}

const tagOf = Object.prototype.toString;

export function asObject(value: JsonValue | undefined): JsonObject | undefined {
	return tagOf.call(value) === "[object Object]"
		? (value as JsonObject)
		: undefined;
}

export function asText(value: JsonValue | undefined): string | undefined {
	return tagOf.call(value) === "[object String]"
		? (value as string)
		: undefined;
}

export function asNumber(value: JsonValue | undefined): number | undefined {
	return tagOf.call(value) === "[object Number]"
		? (value as number)
		: undefined;
}

export function asBoolean(value: JsonValue | undefined): boolean | undefined {
	return tagOf.call(value) === "[object Boolean]"
		? (value as boolean)
		: undefined;
}

export function asList(
	value: JsonValue | undefined,
): readonly JsonValue[] | undefined {
	return Array.isArray(value) ? value : undefined;
}

export function parseJson(text: string): JsonValue {
	return JSON.parse(text) as JsonValue;
}
