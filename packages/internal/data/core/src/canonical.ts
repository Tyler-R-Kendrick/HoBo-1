import { DataCoreError } from "./errors.js";
import {
	canonicalEncode,
	freezeDeep,
	isJsonArray,
	isJsonBoolean,
	isJsonNumber,
	isJsonObject,
	isJsonString,
	type JsonObject,
	type JsonValue,
	sha256Hex,
} from "./json.js";

export const DATASET_SCHEMA_CONTRACT = "hobo.dataset-schema/v1";

export const CANONICAL_TYPES = [
	"bool",
	"int64",
	"float64",
	"decimal",
	"string",
	"bytes",
	"timestamp",
	"date",
	"uuid",
	"json",
	"encrypted",
] as const;

export type CanonicalType = (typeof CANONICAL_TYPES)[number];

export const CANONICAL_KEY_TYPES: readonly CanonicalType[] = Object.freeze([
	"string",
	"int64",
	"uuid",
]);

// domain-view:
export interface DatasetField {
	readonly name: string;
	readonly type: CanonicalType;
	readonly nullable: boolean;
}

// domain-view:
export interface DatasetSchema {
	readonly contract: typeof DATASET_SCHEMA_CONTRACT;
	readonly name: string;
	readonly version: number;
	readonly keyFields: readonly string[];
	readonly fields: readonly DatasetField[];
	readonly open: boolean;
}

export type CanonicalRecord = JsonObject;

const IDENTIFIER_PATTERN = /^[a-z][a-z0-9_]{0,62}$/u;
const INT64_PATTERN = /^-?(0|[1-9][0-9]*)$/u;
const DECIMAL_PATTERN = /^-?[0-9]+(\.[0-9]+)?$/u;
const BASE64_PATTERN =
	/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u;
const DATE_PATTERN = /^([0-9]{4})-([0-9]{2})-([0-9]{2})$/u;
const UUID_PATTERN =
	/^[0-9a-fA-F]{8}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{4}-[0-9a-fA-F]{12}$/u;
const TIMESTAMP_PATTERN =
	/^([0-9]{4})-([0-9]{2})-([0-9]{2})[Tt ]([0-9]{2}):([0-9]{2}):([0-9]{2})(?:\.([0-9]{1,9}))?(Z|z|[+-](?:[01][0-9]|2[0-3]):?[0-5][0-9])$/u;
/** The only members an `encrypted` value has. */
const ENCRYPTED_MEMBERS: readonly string[] = Object.freeze([
	"alg",
	"keyRef",
	"ciphertext",
]);
const INT64_MIN = -(2n ** 63n);
const INT64_MAX = 2n ** 63n - 1n;

function invalidSchema(message: string, field: string): never {
	throw new DataCoreError("INVALID_DATASET_SCHEMA", message, {
		detail: { field },
	});
}

function invalidRecord(message: string, field: string): never {
	throw new DataCoreError("INVALID_RECORD", message, { detail: { field } });
}

export function isPortableIdentifier(value: string): boolean {
	return IDENTIFIER_PATTERN.test(value);
}

function isCanonicalType(value: string): value is CanonicalType {
	return (CANONICAL_TYPES as readonly string[]).includes(value);
}

function parseField(value: JsonValue | undefined, path: string): DatasetField {
	if (!isJsonObject(value)) invalidSchema("field must be an object", path);
	const name = value.name;
	if (!isJsonString(name) || !isPortableIdentifier(name)) {
		invalidSchema(
			"field name must be a lowercase snake_case identifier",
			`${path}.name`,
		);
	}
	const type = value.type;
	if (!isJsonString(type) || !isCanonicalType(type)) {
		invalidSchema(
			`field type must be one of ${CANONICAL_TYPES.join(", ")}`,
			`${path}.type`,
		);
	}
	const nullable = value.nullable ?? false;
	if (!isJsonBoolean(nullable)) {
		invalidSchema("nullable must be a boolean", `${path}.nullable`);
	}
	return Object.freeze({ name, type, nullable });
}

export function parseDatasetSchema(
	value: JsonValue | undefined,
): DatasetSchema {
	if (!isJsonObject(value)) invalidSchema("schema must be an object", "schema");
	const name = value.name;
	if (!isJsonString(name) || !isPortableIdentifier(name)) {
		invalidSchema(
			"dataset name must be a lowercase snake_case identifier",
			"name",
		);
	}
	const version = value.version ?? 1;
	if (!isJsonNumber(version) || !Number.isInteger(version) || version < 1) {
		invalidSchema("version must be a positive integer", "version");
	}
	const rawFields = value.fields;
	if (!isJsonArray(rawFields) || rawFields.length === 0) {
		invalidSchema("fields must be a non-empty array", "fields");
	}
	const fields = rawFields.map((entry, index) =>
		parseField(entry, `fields[${index}]`),
	);
	const byName = new Map<string, DatasetField>();
	for (const field of fields) {
		if (byName.has(field.name)) {
			invalidSchema(`duplicate field ${field.name}`, "fields");
		}
		byName.set(field.name, field);
	}
	const rawKeys = value.keyFields;
	if (!isJsonArray(rawKeys) || rawKeys.length === 0) {
		invalidSchema("keyFields must be a non-empty array", "keyFields");
	}
	const keyFields: string[] = [];
	for (const entry of rawKeys) {
		if (!isJsonString(entry)) {
			invalidSchema("keyFields entries must be field names", "keyFields");
		}
		const field = byName.get(entry);
		if (field === undefined) {
			invalidSchema(`key field ${entry} is not declared`, "keyFields");
		}
		if (field.nullable || !CANONICAL_KEY_TYPES.includes(field.type)) {
			invalidSchema(
				`key field ${entry} must be non-nullable and one of ${CANONICAL_KEY_TYPES.join(", ")}`,
				"keyFields",
			);
		}
		if (keyFields.includes(entry)) {
			invalidSchema(`duplicate key field ${entry}`, "keyFields");
		}
		keyFields.push(entry);
	}
	const open = value.open ?? false;
	if (!isJsonBoolean(open)) invalidSchema("open must be a boolean", "open");
	return Object.freeze({
		contract: DATASET_SCHEMA_CONTRACT,
		name,
		version,
		keyFields: Object.freeze(keyFields),
		fields: Object.freeze(fields),
		open,
	});
}

export function schemaToJson(schema: DatasetSchema): JsonObject {
	return {
		contract: schema.contract,
		name: schema.name,
		version: schema.version,
		keyFields: [...schema.keyFields],
		fields: schema.fields.map((field) => ({
			name: field.name,
			type: field.type,
			nullable: field.nullable,
		})),
		open: schema.open,
	};
}

export function schemaDigest(schema: DatasetSchema): `sha256:${string}` {
	return `sha256:${sha256Hex(canonicalEncode(schemaToJson(schema)))}`;
}

function normalizeInt64(value: JsonValue, field: string): string {
	let text: string;
	if (isJsonNumber(value)) {
		if (!Number.isSafeInteger(value)) {
			invalidRecord(
				"int64 given as a JSON number must be a safe integer; pass a decimal string beyond 2^53",
				field,
			);
		}
		text = String(value);
	} else if (isJsonString(value) && INT64_PATTERN.test(value)) {
		text = value;
	} else {
		return invalidRecord("int64 must be an integer or a decimal string", field);
	}
	const parsed = BigInt(text);
	if (parsed < INT64_MIN || parsed > INT64_MAX) {
		invalidRecord("int64 is out of range", field);
	}
	return parsed.toString();
}

function normalizeDecimal(value: JsonValue, field: string): string {
	if (!isJsonString(value) || !DECIMAL_PATTERN.test(value)) {
		return invalidRecord(
			"decimal must be a plain decimal string such as -12.50",
			field,
		);
	}
	const text: string = value;
	const negative = text.startsWith("-");
	const unsigned = negative ? text.slice(1) : text;
	const [wholeRaw = "0", fractionRaw = ""] = unsigned.split(".");
	const whole = wholeRaw.replace(/^0+(?=[0-9])/u, "");
	const fraction = fractionRaw.replace(/0+$/u, "");
	const magnitude = fraction === "" ? whole : `${whole}.${fraction}`;
	return negative && magnitude !== "0" ? `-${magnitude}` : magnitude;
}

function normalizeBytes(value: JsonValue, field: string): string {
	if (!isJsonString(value) || !BASE64_PATTERN.test(value)) {
		return invalidRecord("bytes must be standard padded base64", field);
	}
	return Buffer.from(value, "base64").toString("base64");
}

function pad(value: number, width: number): string {
	return String(value).padStart(width, "0");
}

function utcMillis(
	year: number,
	month: number,
	day: number,
	hour = 0,
	minute = 0,
	second = 0,
): number {
	const instant = new Date(0);
	instant.setUTCFullYear(year, month - 1, day);
	instant.setUTCHours(hour, minute, second, 0);
	return instant.getTime();
}

function normalizeDate(value: JsonValue, field: string): string {
	const match = isJsonString(value) ? DATE_PATTERN.exec(value) : null;
	if (match === null) return invalidRecord("date must be YYYY-MM-DD", field);
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const probe = new Date(utcMillis(year, month, day));
	if (
		probe.getUTCFullYear() !== year ||
		probe.getUTCMonth() !== month - 1 ||
		probe.getUTCDate() !== day
	) {
		invalidRecord("date is not a real calendar date", field);
	}
	return `${pad(year, 4)}-${pad(month, 2)}-${pad(day, 2)}`;
}

interface InstantReading {
	readonly ok: true;
	readonly utcMs: number;
	readonly micros: string;
}

interface InstantRefusal {
	readonly ok: false;
	readonly message: string;
}

function readInstant(value: string): InstantReading | InstantRefusal {
	const match = TIMESTAMP_PATTERN.exec(value);
	if (match === null) {
		return {
			ok: false,
			message:
				"timestamp must be RFC 3339 with an explicit offset of at most ±23:59",
		};
	}
	const fractionDigits = (match[7] ?? "").padEnd(9, "0");
	if (fractionDigits.slice(6) !== "000") {
		return {
			ok: false,
			message: "timestamp precision beyond microseconds is not representable",
		};
	}
	const micros = fractionDigits.slice(0, 6);
	const offsetText = match[8] ?? "Z";
	let offsetMinutes = 0;
	if (offsetText !== "Z" && offsetText !== "z") {
		const sign = offsetText.startsWith("-") ? -1 : 1;
		const digits = offsetText.slice(1).replace(":", "");
		offsetMinutes =
			sign * (Number(digits.slice(0, 2)) * 60 + Number(digits.slice(2, 4)));
	}
	const year = Number(match[1]);
	const month = Number(match[2]);
	const day = Number(match[3]);
	const hour = Number(match[4]);
	const minute = Number(match[5]);
	const second = Number(match[6]);
	const local = new Date(utcMillis(year, month, day, hour, minute, second));
	if (
		local.getUTCFullYear() !== year ||
		local.getUTCMonth() !== month - 1 ||
		local.getUTCDate() !== day ||
		local.getUTCHours() !== hour ||
		local.getUTCMinutes() !== minute ||
		local.getUTCSeconds() !== second
	) {
		return { ok: false, message: "timestamp is not a real instant" };
	}
	const utcMs = local.getTime() - offsetMinutes * 60_000;
	const utcYear = new Date(utcMs).getUTCFullYear();
	if (utcYear < 0 || utcYear > 9999) {
		return {
			ok: false,
			message: "timestamp is outside years 0000-9999 in UTC",
		};
	}
	return { ok: true, utcMs, micros };
}

function normalizeTimestamp(value: JsonValue, field: string): string {
	if (!isJsonString(value)) {
		return invalidRecord(
			"timestamp must be RFC 3339 with an explicit offset of at most ±23:59",
			field,
		);
	}
	const reading = readInstant(value);
	if (!reading.ok) return invalidRecord(reading.message, field);
	const utc = new Date(reading.utcMs);
	return (
		`${pad(utc.getUTCFullYear(), 4)}-${pad(utc.getUTCMonth() + 1, 2)}-${pad(utc.getUTCDate(), 2)}` +
		`T${pad(utc.getUTCHours(), 2)}:${pad(utc.getUTCMinutes(), 2)}:${pad(utc.getUTCSeconds(), 2)}.${reading.micros}Z`
	);
}

export function instantMicros(value: string): bigint | undefined {
	const reading = readInstant(value);
	return reading.ok
		? BigInt(reading.utcMs) * 1000n + BigInt(reading.micros)
		: undefined;
}

/**
 * An encrypted value is opaque by contract (ADR-0177 decision 9): it moves as
 * ciphertext, so destroying the forgetting key erases every copy at once and
 * no engine, relay, or artifact ever needs the key.
 *
 * It has exactly three members. Anything a cipher needs beside the ciphertext
 * — a nonce, an authentication tag, associated data — is packed into the
 * `ciphertext` bytes by whoever encrypted it. A fourth member is refused, not
 * dropped: dropping `iv` or `tag` would leave a value nobody can decrypt whose
 * digest still agrees on both sides of a move.
 */
function normalizeEncrypted(value: JsonValue, field: string): JsonObject {
	if (!isJsonObject(value)) {
		return invalidRecord(
			"encrypted value must be { alg, keyRef, ciphertext }",
			field,
		);
	}
	const unknown = Object.keys(value).filter(
		(member) => !ENCRYPTED_MEMBERS.includes(member),
	);
	if (unknown.length > 0) {
		invalidRecord(
			`encrypted value has ${unknown.length} member(s) other than ${ENCRYPTED_MEMBERS.join(", ")}; pack a nonce or tag into the ciphertext`,
			field,
		);
	}
	const { alg, keyRef, ciphertext } = value;
	if (!isJsonString(alg) || alg === "") {
		invalidRecord("encrypted.alg must be a non-empty string", field);
	}
	if (!isJsonString(keyRef) || keyRef === "") {
		invalidRecord("encrypted.keyRef must be a non-empty locator", field);
	}
	return {
		alg: wellFormed(alg, field),
		keyRef: wellFormed(keyRef, field),
		ciphertext: normalizeBytes(ciphertext ?? null, `${field}.ciphertext`),
	};
}

function wellFormed(value: string, field: string): string {
	for (let index = 0; index < value.length; index += 1) {
		const unit = value.charCodeAt(index);
		if (unit < 0xd800 || unit > 0xdfff) continue;
		const next = value.charCodeAt(index + 1);
		if (unit <= 0xdbff && next >= 0xdc00 && next <= 0xdfff) {
			index += 1;
			continue;
		}
		invalidRecord("string contains an unpaired surrogate", field);
	}
	return value;
}

/**
 * The one normal form of a number. Negative zero becomes zero: `-0` and `0`
 * encode to the same canonical bytes (`0`), so they digest equal, yet an
 * engine may store them apart (a document store keeps the sign, SQLite's REAL
 * and a text-encoded parameter do not). One value, one form. NaN and the
 * infinities have no JSON encoding at all — they would digest as `null` — so
 * they are refused, never rounded to anything.
 */
function finiteNumber(value: number, what: string, field: string): number {
	if (!Number.isFinite(value)) {
		return invalidRecord(
			`${what} must be finite; NaN and the infinities have no canonical form`,
			field,
		);
	}
	return value === 0 ? 0 : value;
}

function normalizeJson(value: JsonValue, field: string): JsonValue {
	if (isJsonString(value)) return wellFormed(value, field);
	if (isJsonNumber(value))
		return finiteNumber(value, "a number in a json value", field);
	if (isJsonArray(value)) {
		return value.map((item) => normalizeJson(item, field));
	}
	if (isJsonObject(value)) {
		// Entries, not property assignment: a member named `__proto__` is data.
		return Object.fromEntries(
			Object.keys(value).map((key) => [
				wellFormed(key, field),
				normalizeJson(value[key] ?? null, field),
			]),
		);
	}
	return value;
}

export function normalizeCanonicalValue(
	type: CanonicalType,
	value: JsonValue,
	field: string,
): JsonValue {
	switch (type) {
		case "bool":
			return isJsonBoolean(value)
				? value
				: invalidRecord("bool must be true or false", field);
		case "int64":
			return normalizeInt64(value, field);
		case "float64":
			return isJsonNumber(value)
				? finiteNumber(value, "float64", field)
				: invalidRecord("float64 must be a number", field);
		case "decimal":
			return normalizeDecimal(value, field);
		case "string":
			return isJsonString(value)
				? wellFormed(value, field)
				: invalidRecord("string must be a string", field);
		case "bytes":
			return normalizeBytes(value, field);
		case "timestamp":
			return normalizeTimestamp(value, field);
		case "date":
			return normalizeDate(value, field);
		case "uuid":
			return isJsonString(value) && UUID_PATTERN.test(value)
				? value.toLowerCase()
				: invalidRecord("uuid must be 8-4-4-4-12 hexadecimal", field);
		case "json":
			return normalizeJson(value, field);
		case "encrypted":
			return normalizeEncrypted(value, field);
	}
}

export function parseCanonicalRecord(
	schema: DatasetSchema,
	value: JsonValue | undefined,
): CanonicalRecord {
	if (!isJsonObject(value)) invalidRecord("record must be an object", "record");
	// Entries, not property assignment: assigning a key named `__proto__`
	// sets the prototype and silently drops the field.
	const entries: [string, JsonValue][] = [];
	const declared = new Set<string>();
	for (const field of schema.fields) {
		declared.add(field.name);
		const raw = value[field.name];
		if (raw === undefined || raw === null) {
			if (!field.nullable) {
				invalidRecord(`${field.name} is required`, field.name);
			}
			entries.push([field.name, null]);
			continue;
		}
		entries.push([
			field.name,
			normalizeCanonicalValue(field.type, raw, field.name),
		]);
	}
	for (const key of Object.keys(value)) {
		if (declared.has(key)) continue;
		if (!schema.open) {
			invalidRecord(`${key} is not declared by schema ${schema.name}`, key);
		}
		wellFormed(key, key);
		entries.push([key, normalizeJson(value[key] ?? null, key)]);
	}
	return freezeDeep(Object.fromEntries(entries));
}

export function encodeRecordKey(
	schema: DatasetSchema,
	record: CanonicalRecord,
): string {
	return canonicalEncode(schema.keyFields.map((name) => record[name] ?? null));
}

export function decodeRecordKey(
	schema: DatasetSchema,
	key: string,
): CanonicalRecord {
	let parsed: JsonValue;
	try {
		parsed = JSON.parse(key) as JsonValue;
	} catch (cause) {
		throw new DataCoreError("INVALID_RECORD", "key is not canonical JSON", {
			cause,
			detail: { field: "key" },
		});
	}
	if (!isJsonArray(parsed) || parsed.length !== schema.keyFields.length) {
		invalidRecord("key does not match the schema's key fields", "key");
	}
	const result: { [key: string]: JsonValue } = Object.fromEntries(
		schema.keyFields.map((name, index) => {
			const field = schema.fields.find((entry) => entry.name === name);
			const raw = parsed[index] ?? null;
			return [
				name,
				field === undefined
					? raw
					: normalizeCanonicalValue(field.type, raw, name),
			];
		}),
	);
	return freezeDeep(result);
}

export function recordDigest(
	tenant: string,
	key: string,
	record: CanonicalRecord,
): string {
	return sha256Hex(canonicalEncode([tenant, key, record]));
}
