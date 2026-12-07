export const SQLITE_PROVIDER_PORT_CONTRACT_VERSION =
	"hobo.core.sqlite-provider/v1" as const;

export type SqliteInputValue = null | number | bigint | string | Uint8Array;
export type SqliteOutputValue = null | number | bigint | string | Uint8Array;
export type SqliteResultRow = Record<string, SqliteOutputValue>;

export interface SqliteRunChanges {
	readonly changes: number | bigint;
	readonly lastInsertRowid: number | bigint;
}

export interface SqlitePreparedStatement {
	readonly sourceSQL: string;
	run(...params: SqliteInputValue[]): SqliteRunChanges;
	get(...params: SqliteInputValue[]): SqliteResultRow | undefined;
	all(...params: SqliteInputValue[]): SqliteResultRow[];
	setReadBigInts(enabled: boolean): void;
}

export interface SqliteConnection {
	exec(sql: string): void;
	prepare(sql: string): SqlitePreparedStatement;
	close(): void;
}

export interface SqliteOpenOptions {
	readonly readOnly?: boolean;
	readonly timeout?: number;
	readonly readBigInts?: boolean;
}

export interface SqliteProvider {
	readonly id: string;
	open(location: string, options?: SqliteOpenOptions): SqliteConnection;
	backup(source: SqliteConnection, destination: string): Promise<number>;
}

export class SqliteProviderMissingError extends Error {
	readonly code = "HOBO_SQLITE_PROVIDER_MISSING";
	constructor() {
		super(
			"no SQLite provider is installed; install one with installSqliteProvider (the default HoBo build bundles @hobo/data-node-sqlite)",
		);
		this.name = "SqliteProviderMissingError";
	}
}

declare global {
	var hoboSqliteProvider: SqliteProvider | undefined;
}

export function installSqliteProvider(
	provider: SqliteProvider,
	options: { readonly ifAbsent?: boolean } = {},
): SqliteProvider {
	const installed = globalThis.hoboSqliteProvider;
	if (options.ifAbsent && installed) return installed;
	globalThis.hoboSqliteProvider = provider;
	return provider;
}

export function installedSqliteProvider(): SqliteProvider | undefined {
	return globalThis.hoboSqliteProvider;
}

export function uninstallSqliteProvider(): void {
	globalThis.hoboSqliteProvider = undefined;
}

export function sqliteProvider(): SqliteProvider {
	const installed = globalThis.hoboSqliteProvider;
	if (!installed) throw new SqliteProviderMissingError();
	return installed;
}

export function openSqlite(
	location: string,
	options?: SqliteOpenOptions,
	provider: SqliteProvider = sqliteProvider(),
): SqliteConnection {
	return provider.open(location, options);
}
