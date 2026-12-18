import {
	openSqlite,
	type SqliteConnection,
	type SqliteInputValue,
} from "@hobo/core/sqlite";
import {
	CompiledQuery,
	type DatabaseConnection,
	type DatabaseIntrospector,
	type Dialect,
	type DialectAdapter,
	type Driver,
	type Kysely,
	type QueryCompiler,
	type QueryResult,
	SqliteAdapter,
	SqliteIntrospector,
	SqliteQueryCompiler,
} from "kysely";

const READ_QUERY_PATTERN = /^\s*(?:SELECT|PRAGMA|WITH|EXPLAIN)\b/iu;
const RETURNING_CLAUSE_PATTERN = /\bRETURNING\b/iu;

function toSqlInputValue(
	value: SqliteInputValue | Date | boolean | undefined,
): SqliteInputValue {
	if (value === undefined || value === null) return null;
	if (value === true) return 1;
	if (value === false) return 0;
	if (value instanceof Date) return value.toISOString();
	return value;
}

class NodeSqliteConnection implements DatabaseConnection {
	constructor(private readonly db: SqliteConnection) {}

	async executeQuery<R>(compiledQuery: CompiledQuery): Promise<QueryResult<R>> {
		const stmt = this.db.prepare(compiledQuery.sql);
		const params: SqliteInputValue[] = [];
		for (const raw of compiledQuery.parameters) {
			// SAFETY: Kysely CompiledQuery.parameters carries SQL primitive, Date, or boolean values at the driver boundary.
			params.push(
				toSqlInputValue(raw as SqliteInputValue | Date | boolean | undefined),
			);
		}
		const returnsRows =
			READ_QUERY_PATTERN.test(compiledQuery.sql) ||
			RETURNING_CLAUSE_PATTERN.test(compiledQuery.sql);
		if (returnsRows) {
			// SAFETY: Kysely typed query result rows are decoded by Better Auth's adapter layer.
			const rows = stmt.all(...params) as R[];
			return { rows };
		}
		const outcome = stmt.run(...params);
		const numAffectedRows = BigInt(outcome.changes);
		const insertId =
			outcome.lastInsertRowid !== undefined
				? BigInt(outcome.lastInsertRowid)
				: undefined;
		return {
			rows: [],
			numAffectedRows,
			...(insertId !== undefined ? { insertId } : undefined),
		};
	}

	async *streamQuery<R>(
		compiledQuery: CompiledQuery,
	): AsyncIterableIterator<QueryResult<R>> {
		yield await this.executeQuery<R>(compiledQuery);
	}
}

class NodeSqliteDriver implements Driver {
	private db: SqliteConnection | undefined;
	private connection: NodeSqliteConnection | undefined;
	private lockChain: Promise<void> = Promise.resolve();
	private activeRelease: (() => void) | undefined;

	constructor(private readonly filename: string) {}

	async init(): Promise<void> {
		if (this.db !== undefined) return;
		const db = openSqlite(this.filename);
		db.exec("PRAGMA busy_timeout = 5000;");
		db.exec("PRAGMA foreign_keys = ON;");
		if (this.filename !== ":memory:") {
			db.exec("PRAGMA journal_mode = WAL;");
		}
		this.db = db;
		this.connection = new NodeSqliteConnection(db);
	}

	async acquireConnection(): Promise<DatabaseConnection> {
		const previous = this.lockChain;
		let release: () => void = () => undefined;
		this.lockChain = new Promise<void>((resolve) => {
			release = resolve;
		});
		await previous;
		try {
			if (this.connection === undefined) {
				await this.init();
			}
			const active = this.connection;
			if (active === undefined) {
				throw new Error("node:sqlite connection failed to initialize");
			}
			this.activeRelease = release;
			return active;
		} catch (error) {
			release();
			throw error;
		}
	}

	async beginTransaction(connection: DatabaseConnection): Promise<void> {
		await connection.executeQuery(CompiledQuery.raw("BEGIN"));
	}

	async commitTransaction(connection: DatabaseConnection): Promise<void> {
		await connection.executeQuery(CompiledQuery.raw("COMMIT"));
	}

	async rollbackTransaction(connection: DatabaseConnection): Promise<void> {
		await connection.executeQuery(CompiledQuery.raw("ROLLBACK"));
	}

	async releaseConnection(): Promise<void> {
		const release = this.activeRelease;
		this.activeRelease = undefined;
		release?.();
	}

	async destroy(): Promise<void> {
		const release = this.activeRelease;
		this.activeRelease = undefined;
		release?.();
		if (this.db !== undefined) {
			this.db.close();
			this.db = undefined;
			this.connection = undefined;
		}
	}
}

export class NodeSqliteDialect implements Dialect {
	private readonly drivers = new Set<NodeSqliteDriver>();

	constructor(private readonly filename: string) {}

	createAdapter(): DialectAdapter {
		return new SqliteAdapter();
	}

	createDriver(): Driver {
		const driver = new NodeSqliteDriver(this.filename);
		this.drivers.add(driver);
		return driver;
	}

	createIntrospector(db: Kysely<never>): DatabaseIntrospector {
		return new SqliteIntrospector(db);
	}

	createQueryCompiler(): QueryCompiler {
		return new SqliteQueryCompiler();
	}

	async close(): Promise<void> {
		for (const driver of this.drivers) {
			await driver.destroy();
		}
		this.drivers.clear();
	}
}
