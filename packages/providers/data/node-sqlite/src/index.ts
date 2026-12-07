import { backup, DatabaseSync } from "node:sqlite";
import {
	installSqliteProvider,
	type SqliteConnection,
	type SqliteOpenOptions,
	type SqliteProvider,
} from "@hobo/core/sqlite";

export const NODE_SQLITE_PROVIDER_ID = "node:sqlite";

export const nodeSqliteProvider: SqliteProvider = Object.freeze({
	id: NODE_SQLITE_PROVIDER_ID,
	open(location: string, options: SqliteOpenOptions = {}): SqliteConnection {
		return new DatabaseSync(location, options);
	},
	backup(source: SqliteConnection, destination: string): Promise<number> {
		if (!(source instanceof DatabaseSync))
			throw new TypeError(
				"node:sqlite backup needs a connection opened by the node:sqlite provider",
			);
		return backup(source, destination);
	},
});

export function installNodeSqlite(): SqliteProvider {
	return installSqliteProvider(nodeSqliteProvider, { ifAbsent: true });
}
