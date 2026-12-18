const tagOf = Object.prototype.toString;

export type JsonObject = { readonly [key: string]: JsonValue | undefined };
export type JsonValue =
	| string
	| number
	| boolean
	| null
	| readonly JsonValue[]
	| JsonObject;
export type JsonInput = JsonValue | undefined;

export function isJsonString<T>(value: T): value is T & string {
	return Object(value) !== value && tagOf.call(value) === "[object String]";
}

export function isJsonNumber<T>(value: T): value is T & number {
	return Object(value) !== value && tagOf.call(value) === "[object Number]";
}

export function isJsonBoolean<T>(value: T): value is T & boolean {
	return value === true || value === false;
}

export function isJsonArray<T>(value: T): value is T & readonly JsonValue[] {
	return Array.isArray(value);
}

export function isJsonObject<T>(value: T): value is T & JsonObject {
	return (
		value !== null &&
		Object(value) === value &&
		!Array.isArray(value) &&
		tagOf.call(value) === "[object Object]"
	);
}

export function isJsonRecord<T>(value: T): value is T & JsonObject {
	return value !== null && Object(value) === value;
}
