import { mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import type {
	SqliteDriver,
	SqliteRow,
	SqliteValue,
} from "../../src/host/sqlite/driver.js";

export interface ClosableSqliteDriver extends SqliteDriver {
	close(): void;
}

function bind(params: SqliteValue[]): SQLInputValue[] {
	return params.map((value) => {
		if (value === true) return 1;
		if (value === false) return 0;
		return value;
	});
}

export function createNodeSqliteDriver(options: {
	readonly path: string;
}): ClosableSqliteDriver {
	mkdirSync(dirname(options.path), { recursive: true });
	const db = new DatabaseSync(options.path, { readBigInts: true });
	db.exec("PRAGMA journal_mode = WAL");
	db.exec("PRAGMA synchronous = FULL");
	db.exec("PRAGMA foreign_keys = ON");
	db.exec("PRAGMA busy_timeout = 5000");
	return {
		exec(sql) {
			db.exec(sql);
		},
		prepare(sql) {
			const statement = db.prepare(sql);
			return {
				run(...params) {
					const result = statement.run(...bind(params));
					return {
						changes: Number(result.changes),
						lastInsertRowid: result.lastInsertRowid,
					};
				},
				get(...params) {
					const row: SqliteRow | undefined = statement.get(...bind(params));
					return row;
				},
				all(...params) {
					const rows: SqliteRow[] = statement.all(...bind(params));
					return rows;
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
		close() {
			db.close();
		},
	};
}
