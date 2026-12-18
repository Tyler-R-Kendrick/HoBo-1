/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/no-unknown-parameters */
import { types } from "node:util";
import type { AtomicQueueStore } from "./atomic-durable-queue.js";
import { createTimedOperationBoundary } from "./timed-operation-boundary.js";

export interface SqliteQueueDatabase {
	execute(
		query: string,
		...args: unknown[]
	): Promise<readonly Record<string, unknown>[]>;
}

const MAX_STATE_BYTES = 256 * 1024;
const MAX_IN_FLIGHT = 32;
const DEADLINE_MS = 10_000;
const schema =
	"CREATE TABLE IF NOT EXISTS hobo_atomic_queue_state (queue_key TEXT PRIMARY KEY, revision INTEGER NOT NULL, state BLOB NOT NULL)";

function copyStoredState(value: unknown): Uint8Array | undefined {
	if (types.isUint8Array(value)) {
		if (
			types.isSharedArrayBuffer(value.buffer) ||
			value.byteLength > MAX_STATE_BYTES
		)
			return undefined;
		return new Uint8Array(value);
	}
	if (
		!Array.isArray(value) ||
		types.isProxy(value) ||
		value.length > MAX_STATE_BYTES
	)
		return undefined;
	const bytes = new Uint8Array(value.length);
	for (let index = 0; index < value.length; index++) {
		const field = Object.getOwnPropertyDescriptor(value, String(index));
		if (
			!field ||
			!Object.hasOwn(field, "value") ||
			!Number.isInteger(field.value) ||
			field.value < 0 ||
			field.value > 255
		)
			return undefined;
		bytes[index] = field.value;
	}
	return bytes;
}

export function createSqliteAtomicQueueStore(options: {
	readonly database: SqliteQueueDatabase;
	readonly queueKey: string;
}): AtomicQueueStore {
	const { database, queueKey } = options;
	if (
		typeof queueKey !== "string" ||
		!/^[A-Za-z0-9._:-]{1,128}$/u.test(queueKey)
	)
		throw new TypeError("sqlite_queue.invalid_key");
	const execute = database.execute.bind(database);
	const boundary = createTimedOperationBoundary(MAX_IN_FLIGHT, DEADLINE_MS);
	function bounded<T>(run: () => Promise<T>): Promise<T | undefined> {
		return boundary.run<T | undefined>(undefined, undefined, run);
	}
	return Object.freeze({
		async load() {
			const result = await bounded(async () => {
				await execute(schema);
				return execute(
					"SELECT revision, state FROM hobo_atomic_queue_state WHERE queue_key = ?",
					queueKey,
				);
			});
			try {
				if (result === undefined || !Array.isArray(result) || result.length > 1)
					return { status: "unavailable" as const };
				if (result.length === 0) return { status: "missing" as const };
				const row = result[0];
				const state = row && copyStoredState(row.state);
				if (
					!row ||
					!Number.isSafeInteger(row.revision) ||
					Number(row.revision) < 1 ||
					state === undefined
				)
					return { status: "unavailable" as const };
				return {
					status: "available" as const,
					revision: Number(row.revision),
					bytes: state,
				};
			} catch {
				return { status: "unavailable" as const };
			}
		},
		async compareAndSwap(revision: number, bytes: Uint8Array) {
			if (
				!Number.isSafeInteger(revision) ||
				revision < 0 ||
				revision >= Number.MAX_SAFE_INTEGER ||
				!types.isUint8Array(bytes) ||
				types.isSharedArrayBuffer(bytes.buffer) ||
				bytes.byteLength > MAX_STATE_BYTES
			)
				throw new TypeError("sqlite_queue.invalid_write");
			const state = new Uint8Array(bytes);
			const result = await bounded(async () => {
				await execute(schema);
				return revision === 0
					? execute(
							"INSERT INTO hobo_atomic_queue_state (queue_key, revision, state) VALUES (?, 1, ?) ON CONFLICT(queue_key) DO NOTHING RETURNING revision",
							queueKey,
							state,
						)
					: execute(
							"UPDATE hobo_atomic_queue_state SET revision = revision + 1, state = ? WHERE queue_key = ? AND revision = ? RETURNING revision",
							state,
							queueKey,
							revision,
						);
			});
			try {
				return {
					status:
						Array.isArray(result) &&
						result.length === 1 &&
						result[0]?.revision === revision + 1
							? ("committed" as const)
							: ("unknown" as const),
				};
			} catch {
				return { status: "unknown" as const };
			}
		},
	});
}
