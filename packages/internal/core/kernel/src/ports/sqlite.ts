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

export type SqliteProviderStorage = "filesystem" | "opfs" | "memory";

export interface SqliteProvider {
	readonly id: string;
	readonly storage?: SqliteProviderStorage;
	readonly installModule?: string;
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

export class SqliteProviderNotTransferableError extends Error {
	readonly code = "HOBO_SQLITE_PROVIDER_NOT_TRANSFERABLE";
	constructor(id: string) {
		super(
			`SQLite provider ${id} names no installModule, so a worker thread or child process cannot load it`,
		);
		this.name = "SqliteProviderNotTransferableError";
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

export function sqliteProviderInstallModule(
	provider: SqliteProvider = sqliteProvider(),
): string {
	if (!provider.installModule)
		throw new SqliteProviderNotTransferableError(provider.id);
	return provider.installModule;
}

export function openSqlite(
	location: string,
	options?: SqliteOpenOptions,
	provider: SqliteProvider = sqliteProvider(),
): SqliteConnection {
	return provider.open(location, options);
}
