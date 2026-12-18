import type {
	SqliteConnection,
	SqliteInputValue,
	SqliteOpenOptions,
	SqliteOutputValue,
	SqlitePreparedStatement,
	SqliteProvider,
	SqliteResultRow,
	SqliteRunChanges,
} from "@hobo/core/sqlite";
import type {
	BindableValue,
	Database,
	PreparedStatement,
	Sqlite3Static,
} from "@sqlite.org/sqlite-wasm";

export const WASM_SQLITE_PROVIDER_ID = "sqlite-wasm";

export interface WasmSqliteProviderOptions {
	readonly vfs?: string;
	readonly statementCacheSize?: number;
	readonly installModule?: string;
}

const MEMORY_LOCATIONS = new Set(["", ":memory:"]);

export function createWasmSqliteProvider(
	sqlite3: Sqlite3Static,
	options: WasmSqliteProviderOptions = {},
): SqliteProvider {
	const connections = new WeakSet<SqliteConnection>();
	const provider = {
		id: WASM_SQLITE_PROVIDER_ID,
		storage: options.vfs ? "opfs" : "memory",
		open(location: string, openOptions: SqliteOpenOptions = {}) {
			const memory = MEMORY_LOCATIONS.has(location);
			const flags = openOptions.readOnly ? "r" : "c";
			const db = memory
				? new sqlite3.oo1.DB({ filename: ":memory:", flags })
				: new sqlite3.oo1.DB({
						filename: location,
						flags,
						vfs: options.vfs ?? "unix-dotfile",
					});
			try {
				db.exec(
					`PRAGMA busy_timeout = ${Math.max(0, Math.trunc(openOptions.timeout ?? 0))}`,
				);
				if (!memory && options.vfs) db.exec("PRAGMA locking_mode = EXCLUSIVE");
			} catch (error) {
				db.close();
				throw error;
			}
			const connection = wrapDatabase(
				sqlite3,
				db,
				openOptions.readBigInts === true,
				options.statementCacheSize ?? 256,
			);
			connections.add(connection);
			return connection;
		},
		async backup(source: SqliteConnection, destination: string) {
			if (!connections.has(source))
				throw new TypeError(
					"sqlite-wasm backup needs a connection opened by the sqlite-wasm provider",
				);
			source.exec(`VACUUM INTO '${destination.replaceAll("'", "''")}'`);
			const row = source.prepare("PRAGMA page_count").get();
			return Number(row?.page_count ?? 0);
		},
	} satisfies SqliteProvider;
	return Object.freeze(
		options.installModule
			? { ...provider, installModule: options.installModule }
			: provider,
	);
}

function wrapDatabase(
	sqlite3: Sqlite3Static,
	db: Database,
	readBigIntsByDefault: boolean,
	cacheSize: number,
): SqliteConnection {
	const cache = new Map<string, PreparedStatement>();
	const statement = (sql: string): PreparedStatement => {
		const cached = cache.get(sql);
		if (cached) {
			cache.delete(sql);
			cache.set(sql, cached);
			return cached;
		}
		const prepared = db.prepare(sql);
		cache.set(sql, prepared);
		if (cache.size > cacheSize) {
			const [oldestSql, oldest] = cache.entries().next().value ?? [];
			if (oldestSql !== undefined && oldest) {
				cache.delete(oldestSql);
				oldest.finalize();
			}
		}
		return prepared;
	};
	return {
		exec(sql: string) {
			db.exec(sql);
		},
		prepare(sql: string): SqlitePreparedStatement {
			statement(sql);
			let readBigInts = readBigIntsByDefault;
			const execute = <T>(
				params: SqliteInputValue[],
				body: (stmt: PreparedStatement) => T,
			): T => {
				const stmt = statement(sql);
				try {
					stmt.clearBindings();
					if (params.length > 0) stmt.bind(params.map(toBindable));
					return body(stmt);
				} finally {
					stmt.reset(true);
				}
			};
			const row = (stmt: PreparedStatement): SqliteResultRow => {
				const result: Record<string, SqliteOutputValue> = {};
				for (let index = 0; index < stmt.columnCount; index++)
					result[stmt.getColumnName(index)] = readColumn(
						sqlite3,
						stmt,
						index,
						readBigInts,
					);
				return result;
			};
			return {
				sourceSQL: sql,
				setReadBigInts(enabled: boolean) {
					readBigInts = enabled;
				},
				run(...params: SqliteInputValue[]): SqliteRunChanges {
					return execute(params, (stmt) => {
						while (stmt.step());
						return {
							changes: sqlite3.capi.sqlite3_changes(db),
							lastInsertRowid: integer(
								sqlite3.capi.sqlite3_last_insert_rowid(db),
								readBigInts,
							),
						};
					});
				},
				get(...params: SqliteInputValue[]) {
					return execute(params, (stmt) =>
						stmt.step() ? row(stmt) : undefined,
					);
				},
				all(...params: SqliteInputValue[]) {
					return execute(params, (stmt) => {
						const rows: SqliteResultRow[] = [];
						while (stmt.step()) rows.push(row(stmt));
						return rows;
					});
				},
			};
		},
		close() {
			for (const stmt of cache.values()) stmt.finalize();
			cache.clear();
			db.close();
		},
	};
}

function toBindable(value: SqliteInputValue): BindableValue {
	return value;
}

function readColumn(
	sqlite3: Sqlite3Static,
	stmt: PreparedStatement,
	index: number,
	readBigInts: boolean,
): SqliteOutputValue {
	const { capi } = sqlite3;
	const type = capi.sqlite3_column_type(stmt, index);
	if (type === capi.SQLITE_NULL) return null;
	if (type === capi.SQLITE_INTEGER)
		return integer(capi.sqlite3_column_int64(stmt, index), readBigInts);
	if (type === capi.SQLITE_FLOAT)
		return capi.sqlite3_column_double(stmt, index);
	if (type === capi.SQLITE_TEXT) return capi.sqlite3_column_text(stmt, index);
	const blob = stmt.get(index, capi.SQLITE_BLOB);
	return blob instanceof Uint8Array ? blob : new Uint8Array();
}

const MAX_SAFE = BigInt(Number.MAX_SAFE_INTEGER);
const MIN_SAFE = BigInt(Number.MIN_SAFE_INTEGER);

function integer(value: bigint, readBigInts: boolean): number | bigint {
	if (readBigInts) return value;
	if (value > MAX_SAFE || value < MIN_SAFE)
		throw new RangeError(
			`Value is too large to be represented as a JavaScript number: ${value}`,
		);
	return Number(value);
}
