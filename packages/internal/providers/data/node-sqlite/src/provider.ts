import { backup, DatabaseSync } from "node:sqlite";
import type {
	SqliteConnection,
	SqliteOpenOptions,
	SqliteProvider,
} from "@hobo/core/sqlite";

export const NODE_SQLITE_PROVIDER_ID = "node:sqlite";

export const nodeSqliteProvider: SqliteProvider = Object.freeze({
	id: NODE_SQLITE_PROVIDER_ID,
	storage: "filesystem",
	installModule: new URL("./install.js", import.meta.url).href,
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
