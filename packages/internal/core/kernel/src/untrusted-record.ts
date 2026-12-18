import type { JsonObject, JsonValue } from "./json.js";

export type UntrustedValue =
	| string
	| number
	| boolean
	| null
	| readonly UntrustedValue[]
	| UntrustedRecord;

export type UntrustedRecord = ReadonlyMap<string, UntrustedValue>;

export type KeyScreen = (key: string) => boolean;

export class UntrustedRecordError extends TypeError {
	readonly path: string;

	constructor(path: string, reason: string) {
		super(`${path}: ${reason}`);
		this.name = "UntrustedRecordError";
		this.path = path;
	}
}

const MAX_DEPTH = 256;
const ROOT_PATH = "$";
const tagOf = Object.prototype.toString;

function childPath(path: string, segment: string | number): string {
	return `${path}.${segment}`;
}

function ownDataValue<T extends object>(
	source: T,
	key: string,
	path: string,
): PropertyDescriptor {
	const descriptor = Object.getOwnPropertyDescriptor(source, key);
	if (descriptor === undefined || !Object.hasOwn(descriptor, "value"))
		throw new UntrustedRecordError(
			childPath(path, key),
			"accessor properties are not record data",
		);
	return descriptor;
}

function parseArray<T extends object>(
	source: T & { readonly length: number },
	path: string,
	depth: number,
	ancestors: Set<object>,
): readonly UntrustedValue[] {
	const items: UntrustedValue[] = [];
	for (let index = 0; index < source.length; index++) {
		const key = String(index);
		if (!Object.hasOwn(source, key))
			throw new UntrustedRecordError(
				childPath(path, index),
				"sparse arrays are not record data",
			);
		const descriptor = ownDataValue(source, key, path);
		items.push(
			parseNode(descriptor.value, childPath(path, index), depth, ancestors),
		);
	}
	return Object.freeze(items);
}

function parseObject<T extends object>(
	source: T,
	path: string,
	depth: number,
	ancestors: Set<object>,
): UntrustedRecord {
	if (Object.getOwnPropertySymbols(source).length > 0)
		throw new UntrustedRecordError(path, "symbol keys are not record data");
	const entries = new Map<string, UntrustedValue>();
	for (const key of Object.getOwnPropertyNames(source)) {
		const descriptor = ownDataValue(source, key, path);
		entries.set(
			key,
			parseNode(descriptor.value, childPath(path, key), depth, ancestors),
		);
	}
	return entries;
}

function parseNode<T>(
	value: T,
	path: string,
	depth: number,
	ancestors: Set<object>,
): UntrustedValue {
	if (value === null) return null;
	if (value === undefined)
		throw new UntrustedRecordError(path, "undefined is not record data");
	const tag = tagOf.call(value);
	if (Object(value) !== value) {
		if (tag === "[object String]") return String(value);
		if (tag === "[object Boolean]") return value === true;
		if (tag !== "[object Number]")
			throw new UntrustedRecordError(path, `${tag} is not record data`);
		const number = Number(value);
		if (!Number.isFinite(number))
			throw new UntrustedRecordError(path, "non-finite numbers are not JSON");
		return number;
	}
	if (tag !== "[object Array]" && tag !== "[object Object]")
		throw new UntrustedRecordError(path, `${tag} is not record data`);
	if (depth >= MAX_DEPTH)
		throw new UntrustedRecordError(path, `nesting exceeds ${MAX_DEPTH} levels`);
	const source: object = Object(value);
	if (ancestors.has(source))
		throw new UntrustedRecordError(path, "cyclic values are not record data");
	ancestors.add(source);
	try {
		if (Array.isArray(source))
			return parseArray(source, path, depth + 1, ancestors);
		const prototype = Object.getPrototypeOf(source);
		if (prototype !== null && prototype !== Object.prototype)
			throw new UntrustedRecordError(
				path,
				"class instances are not record data",
			);
		return parseObject(source, path, depth + 1, ancestors);
	} finally {
		ancestors.delete(source);
	}
}

export function parseUntrustedValue<T>(value: T): UntrustedValue {
	return parseNode(value, ROOT_PATH, 0, new Set());
}

export function isUntrustedRecord(
	value: UntrustedValue | undefined,
): value is UntrustedRecord {
	return value instanceof Map;
}

export function parseUntrustedRecord<T>(value: T): UntrustedRecord {
	const parsed = parseUntrustedValue(value);
	if (!isUntrustedRecord(parsed))
		throw new UntrustedRecordError(ROOT_PATH, "expected a record");
	return parsed;
}

export function parseUntrustedJson(text: string): UntrustedValue {
	let decoded: JsonValue;
	try {
		decoded = JSON.parse(text);
	} catch (error) {
		throw new UntrustedRecordError(
			ROOT_PATH,
			error instanceof Error ? error.message : "malformed JSON",
		);
	}
	return parseUntrustedValue(decoded);
}

export function isUntrustedList(
	value: UntrustedValue | undefined,
): value is readonly UntrustedValue[] {
	return Array.isArray(value);
}

export function screenKeys(
	value: UntrustedValue,
	screen: KeyScreen,
): readonly string[] {
	const found: string[] = [];
	const pending: Array<readonly [string, UntrustedValue]> = [["", value]];
	while (pending.length > 0) {
		const next = pending.pop();
		if (next === undefined) break;
		const [path, node] = next;
		const prefix = path === "" ? "" : `${path}.`;
		if (isUntrustedRecord(node)) {
			for (const [key, child] of node) {
				if (screen(key)) found.push(`${prefix}${key}`);
				pending.push([`${prefix}${key}`, child]);
			}
		} else if (isUntrustedList(node)) {
			for (const [index, child] of node.entries())
				pending.push([`${prefix}${index}`, child]);
		}
	}
	return found;
}

export function findScreenedKey(
	value: UntrustedValue,
	screen: KeyScreen,
): string | undefined {
	return screenKeys(value, screen)[0];
}

export function toNullPrototypeJson(value: UntrustedValue): JsonValue {
	if (isUntrustedRecord(value)) {
		const record: { [key: string]: JsonValue } = Object.create(null);
		for (const [key, child] of value) {
			Object.defineProperty(record, key, {
				value: toNullPrototypeJson(child),
				enumerable: true,
				writable: false,
				configurable: false,
			});
		}
		const frozen: JsonObject = Object.freeze(record);
		return frozen;
	}
	if (isUntrustedList(value)) {
		const items: JsonValue[] = value.map(toNullPrototypeJson);
		Object.freeze(items);
		return items;
	}
	return value;
}
