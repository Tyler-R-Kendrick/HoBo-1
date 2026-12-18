import { isJsonBigInt, isJsonNumber, isJsonString } from "@hobo/core/json";
import {
	openSqlite,
	type SqliteConnection,
	type SqlitePreparedStatement,
} from "@hobo/core/sqlite";
import type {
	SqliteDriver,
	SqliteRow,
	SqliteRunResult,
	SqliteStatement,
	SqliteValue,
} from "./driver.js";
import { NATIVE_PRAGMAS } from "./schema.js";

interface SqliteNativeRunResult {
	changes: number | bigint;
	lastInsertRowid: number | bigint;
}

type NativeBindValue = Exclude<SqliteValue, boolean>;

export function createMemoryNodeSqliteDriver(): SqliteDriver {
	const db = openSqlite(":memory:", { readBigInts: true });
	applyNodePragmas(db);
	return createSqliteConnectionDriver(db, "memory");
}

function applyNodePragmas(db: SqliteConnection): void {
	db.exec(`PRAGMA journal_mode = ${NATIVE_PRAGMAS.journal_mode}`);
	db.exec(`PRAGMA synchronous = ${NATIVE_PRAGMAS.synchronous}`);
	db.exec(`PRAGMA foreign_keys = ${NATIVE_PRAGMAS.foreign_keys}`);
	db.exec(`PRAGMA busy_timeout = ${NATIVE_PRAGMAS.busy_timeout}`);
}

export function createSqliteConnectionDriver(
	db: SqliteConnection,
	kind: SqliteDriver["kind"],
): SqliteDriver {
	const statements = new Map<string, SqlitePreparedStatement>();
	return {
		kind,
		exec(sql: string) {
			db.exec(sql);
		},
		prepare(sql: string): SqliteStatement {
			let stmt = statements.get(sql);
			if (!stmt) {
				stmt = db.prepare(sql);
				statements.set(sql, stmt);
			}
			return {
				run(...params: SqliteValue[]): SqliteRunResult {
					const normalized = normalizeParams(params);
					const raw = stmt.run(...normalized);
					const result: SqliteNativeRunResult = raw;
					const changes = isJsonBigInt(result.changes)
						? Number(result.changes)
						: result.changes;
					return {
						changes,
						lastInsertRowid: result.lastInsertRowid,
					};
				},
				get(...params: SqliteValue[]) {
					const normalized = normalizeParams(params);
					const row = stmt.get(...normalized);
					if (row === undefined) return undefined;
					const mapped: SqliteRow = row;
					return mapped;
				},
				all(...params: SqliteValue[]) {
					const normalized = normalizeParams(params);
					const rows = stmt.all(...normalized);
					const mapped: SqliteRow[] = rows;
					return mapped;
				},
			};
		},
		beginImmediate() {
			db.exec("BEGIN IMMEDIATE");
		},
		commit() {
			db.exec("COMMIT");
		},
		rollback() {
			db.exec("ROLLBACK");
		},
		pragma(name: string, value?: string | number) {
			if (value === undefined) {
				const row = db.prepare(`PRAGMA ${name}`).get();
				if (!row) return null;
				const v = Object.values(row)[0];
				if (isJsonString(v) || isJsonNumber(v)) return v;
				return v === null || v === undefined ? null : String(v);
			}
			db.exec(`PRAGMA ${name} = ${value}`);
			return value;
		},
		close() {
			statements.clear();
			db.close();
		},
	};
}

function normalizeParams(params: SqliteValue[]): NativeBindValue[] {
	return params.map((value) => {
		if (value === true) return 1;
		if (value === false) return 0;
		return value;
	});
}
