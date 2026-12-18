export type SqliteValue =
	| null
	| number
	| bigint
	| string
	| Uint8Array
	| boolean;

export interface SqliteRunResult {
	readonly changes: number;
	readonly lastInsertRowid: number | bigint;
}

export interface SqliteRow {
	readonly [key: string]: SqliteValue | undefined;
}

export interface SqliteStatement {
	run(...params: SqliteValue[]): SqliteRunResult;
	get(...params: SqliteValue[]): SqliteRow | undefined;
	all(...params: SqliteValue[]): SqliteRow[];
}

export interface SqliteDriver {
	exec(sql: string): void;
	prepare(sql: string): SqliteStatement;
	beginImmediate(): void;
	commit(): void;
	rollback(): void;
}

const tagOf = Object.prototype.toString;

function isNumber<T>(value: T): value is T & number {
	return tagOf.call(value) === "[object Number]";
}

function isBigInt<T>(value: T): value is T & bigint {
	return tagOf.call(value) === "[object BigInt]";
}

function isText<T>(value: T): value is T & string {
	return tagOf.call(value) === "[object String]";
}

export function asNumber<T>(value: T, field: string): number {
	if (isNumber(value) && Number.isFinite(value)) return value;
	if (isBigInt(value)) {
		if (
			value > BigInt(Number.MAX_SAFE_INTEGER) ||
			value < BigInt(Number.MIN_SAFE_INTEGER)
		) {
			throw new TypeError(`${field} bigint out of safe number range`);
		}
		return Number(value);
	}
	if (isText(value) && value !== "" && Number.isFinite(Number(value))) {
		return Number(value);
	}
	throw new TypeError(`${field} must be a number`);
}

export function asText<T>(value: T, field: string): string {
	if (isText(value)) return value;
	throw new TypeError(`${field} must be a string`);
}
