/* oxlint-disable anti-slop/no-unsafe-dictionary-type, anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
import { types } from "node:util";
import {
	ATOMIC_DOCUMENT_MAX_BATCH,
	ATOMIC_DOCUMENT_MAX_BATCH_BYTES,
	ATOMIC_DOCUMENT_MAX_KEY_BYTES,
	ATOMIC_DOCUMENT_MAX_RECORD_BYTES,
	type AtomicDocumentChange,
	type AtomicDocumentExecutor,
	AtomicDocumentOutcomeUnknown,
} from "@hobo/data-core";

export interface SqliteDocumentTransaction {
	execute(
		query: string,
		...parameters: string[]
	): Promise<readonly Record<string, unknown>[]>;
}

export interface SqliteDocumentDatabase extends SqliteDocumentTransaction {
	transaction<T>(
		operation: (transaction: SqliteDocumentTransaction) => Promise<T>,
	): Promise<T>;
}

export class SqliteDocumentExecutorError extends Error {
	constructor(
		readonly code:
			| "invalid"
			| "denied"
			| "capacity"
			| "unavailable"
			| "corrupt",
	) {
		super(`sqlite_document.${code}`);
		this.name = "SqliteDocumentExecutorError";
	}
}

const SCHEMA =
	"CREATE TABLE IF NOT EXISTS hobo_documents (document_key TEXT PRIMARY KEY, document_value TEXT NOT NULL)";
export async function initializeSqliteDocumentDatabase(
	database: SqliteDocumentTransaction,
): Promise<void> {
	await database.execute(SCHEMA);
}

const MAX_IN_FLIGHT = 32;
const MAX_TIMEOUT_MS = 300_000;

function checkedText(
	value: unknown,
	limit: number,
	allowEmpty: boolean,
): string {
	if (
		typeof value !== "string" ||
		(!allowEmpty && value.length === 0) ||
		/[\uD800-\uDFFF]/u.test(value) ||
		Buffer.byteLength(value, "utf8") > limit
	)
		throw new SqliteDocumentExecutorError("invalid");
	return value;
}

export function createSqliteDocumentExecutor(options: {
	readonly database: SqliteDocumentDatabase;
	readonly maxInFlight: number;
	readonly timeoutMs: number;
	readonly authorize: (
		claim: Readonly<{
			operation: "get" | "insert" | "transact";
			phase: "dispatch" | "disclose";
			keys: readonly string[];
		}>,
	) => boolean;
}): AtomicDocumentExecutor {
	const { database, maxInFlight, timeoutMs, authorize } = options;
	if (
		typeof database !== "object" ||
		database === null ||
		types.isProxy(database) ||
		typeof database.execute !== "function" ||
		typeof database.transaction !== "function" ||
		typeof authorize !== "function" ||
		types.isProxy(authorize) ||
		!Number.isSafeInteger(maxInFlight) ||
		maxInFlight < 1 ||
		maxInFlight > MAX_IN_FLIGHT ||
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs < 1 ||
		timeoutMs > MAX_TIMEOUT_MS
	)
		throw new SqliteDocumentExecutorError("invalid");
	const execute = database.execute.bind(database);
	const transaction = database.transaction.bind(database);
	let active = 0;
	async function bounded<T>(
		operation: "get" | "insert" | "transact",
		keys: readonly string[],
		run: () => Promise<T>,
	): Promise<T> {
		if (active >= maxInFlight)
			throw new SqliteDocumentExecutorError("capacity");
		active++;
		const deadline = performance.now() + timeoutMs;
		const capturedKeys = Object.freeze([...keys]);
		let returned = false;
		let pending = 0;
		let released = false;
		let quarantined = false;
		let started = false;
		const release = () => {
			if (returned && pending === 0 && !released && !quarantined) {
				released = true;
				active--;
			}
		};
		const permitted = (phase: "dispatch" | "disclose") => {
			try {
				if (returned || performance.now() >= deadline) return false;
				const decision: unknown = authorize(
					Object.freeze({ operation, phase, keys: capturedKeys }),
				);
				if (typeof decision === "boolean")
					return decision && performance.now() < deadline;
				if (
					types.isPromise(decision) &&
					Object.getPrototypeOf(decision) === Promise.prototype &&
					Object.getOwnPropertyDescriptor(decision, "constructor") === undefined
				) {
					pending++;
					try {
						void Promise.prototype.then.call(
							decision,
							() => {
								pending--;
								release();
							},
							() => {
								pending--;
								release();
							},
						);
					} catch {
						pending--;
						quarantined = true;
					}
				} else if (
					(typeof decision === "object" && decision !== null) ||
					typeof decision === "function"
				)
					quarantined = true;
				return false;
			} catch {
				return false;
			}
		};
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			if (!permitted("dispatch"))
				throw new SqliteDocumentExecutorError(
					performance.now() >= deadline ? "unavailable" : "denied",
				);
			pending++;
			const work = Promise.resolve()
				.then(() => {
					if (performance.now() >= deadline)
						throw new SqliteDocumentExecutorError("unavailable");
					started = true;
					return run();
				})
				.finally(() => {
					pending--;
					release();
				});
			const value = await Promise.race([
				work,
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() => reject(new SqliteDocumentExecutorError("unavailable")),
						Math.max(0, deadline - performance.now()),
					);
				}),
			]);
			if (!permitted("disclose"))
				throw new SqliteDocumentExecutorError(
					performance.now() >= deadline ? "unavailable" : "denied",
				);
			return value;
		} catch (cause) {
			if (operation !== "get" && started)
				throw new AtomicDocumentOutcomeUnknown(cause);
			if (cause instanceof SqliteDocumentExecutorError) throw cause;
			throw new SqliteDocumentExecutorError("unavailable");
		} finally {
			if (timer !== undefined) clearTimeout(timer);
			returned = true;
			release();
		}
	}
	return Object.freeze({
		async get(key: string) {
			const name = checkedText(key, ATOMIC_DOCUMENT_MAX_KEY_BYTES, false);
			return bounded("get", [name], async () => {
				const rows = await execute(
					"SELECT document_value FROM hobo_documents WHERE document_key = ?",
					name,
				);
				if (!Array.isArray(rows) || rows.length > 1)
					throw new SqliteDocumentExecutorError("corrupt");
				if (rows.length === 0) return undefined;
				const row = rows[0];
				if (!row || typeof row !== "object" || types.isProxy(row))
					throw new SqliteDocumentExecutorError("corrupt");
				const field = Object.getOwnPropertyDescriptor(row, "document_value");
				if (!field || !Object.hasOwn(field, "value"))
					throw new SqliteDocumentExecutorError("corrupt");
				try {
					return checkedText(
						field.value,
						ATOMIC_DOCUMENT_MAX_RECORD_BYTES,
						true,
					);
				} catch {
					throw new SqliteDocumentExecutorError("corrupt");
				}
			});
		},
		async insertIfAbsent(key: string, value: string) {
			const name = checkedText(key, ATOMIC_DOCUMENT_MAX_KEY_BYTES, false);
			const content = checkedText(
				value,
				ATOMIC_DOCUMENT_MAX_RECORD_BYTES,
				true,
			);
			return bounded("insert", [name], async () => {
				const rows = await execute(
					"INSERT INTO hobo_documents (document_key, document_value) VALUES (?, ?) ON CONFLICT(document_key) DO NOTHING RETURNING document_key",
					name,
					content,
				);
				if (!Array.isArray(rows) || rows.length > 1)
					throw new SqliteDocumentExecutorError("corrupt");
				if (rows.length === 0) return false;
				const row = rows[0];
				const field =
					row && typeof row === "object" && !types.isProxy(row)
						? Object.getOwnPropertyDescriptor(row, "document_key")
						: undefined;
				if (!field || !Object.hasOwn(field, "value") || field.value !== name)
					throw new SqliteDocumentExecutorError("corrupt");
				return true;
			});
		},
		async transact(changes: readonly AtomicDocumentChange[]) {
			if (
				!Array.isArray(changes) ||
				types.isProxy(changes) ||
				changes.length < 1 ||
				changes.length > ATOMIC_DOCUMENT_MAX_BATCH ||
				Reflect.ownKeys(changes).length !== changes.length + 1
			)
				throw new SqliteDocumentExecutorError("invalid");
			const copy: AtomicDocumentChange[] = [];
			const keys: string[] = [];
			let size = 0;
			for (let index = 0; index < changes.length; index++) {
				const field = Object.getOwnPropertyDescriptor(changes, String(index));
				const item =
					field && Object.hasOwn(field, "value") ? field.value : undefined;
				if (
					!item ||
					typeof item !== "object" ||
					types.isProxy(item) ||
					Reflect.ownKeys(item).length !== 2
				)
					throw new SqliteDocumentExecutorError("invalid");
				const keyField = Object.getOwnPropertyDescriptor(item, "key");
				const valueField = Object.getOwnPropertyDescriptor(item, "value");
				if (
					!keyField ||
					!valueField ||
					!Object.hasOwn(keyField, "value") ||
					!Object.hasOwn(valueField, "value")
				)
					throw new SqliteDocumentExecutorError("invalid");
				const name = checkedText(
					keyField.value,
					ATOMIC_DOCUMENT_MAX_KEY_BYTES,
					false,
				);
				const value =
					valueField.value === undefined
						? undefined
						: checkedText(
								valueField.value,
								ATOMIC_DOCUMENT_MAX_RECORD_BYTES,
								true,
							);
				if (keys.includes(name))
					throw new SqliteDocumentExecutorError("invalid");
				keys.push(name);
				copy.push({ key: name, value });
				size +=
					Buffer.byteLength(name, "utf8") +
					(value === undefined ? 0 : Buffer.byteLength(value, "utf8"));
				if (size > ATOMIC_DOCUMENT_MAX_BATCH_BYTES)
					throw new SqliteDocumentExecutorError("invalid");
			}
			await bounded("transact", keys, () =>
				transaction(async (tx) => {
					for (const item of copy) {
						if (item.value === undefined)
							await tx.execute(
								"DELETE FROM hobo_documents WHERE document_key = ?",
								item.key,
							);
						else
							await tx.execute(
								"INSERT INTO hobo_documents (document_key, document_value) VALUES (?, ?) ON CONFLICT(document_key) DO UPDATE SET document_value = excluded.document_value",
								item.key,
								item.value,
							);
					}
				}),
			);
		},
	});
}
