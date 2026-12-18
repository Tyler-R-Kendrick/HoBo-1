import { installSqliteProvider, type SqliteProvider } from "@hobo/core/sqlite";
import { nodeSqliteProvider } from "./provider.js";

export { NODE_SQLITE_PROVIDER_ID, nodeSqliteProvider } from "./provider.js";

export function installNodeSqlite(): SqliteProvider {
	return installSqliteProvider(nodeSqliteProvider, { ifAbsent: true });
}
