import {
	installedSqliteProvider,
	installSqliteProvider,
	type SqliteProvider,
} from "@hobo/core/sqlite";
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { createWasmSqliteProvider } from "./provider.js";

export {
	createWasmSqliteProvider,
	WASM_SQLITE_PROVIDER_ID,
	type WasmSqliteProviderOptions,
} from "./provider.js";

export interface InstallWasmSqliteOptions {
	readonly opfs?:
		| false
		| { readonly name?: string; readonly capacity?: number };
}

export const WASM_SQLITE_INSTALL_MODULE = new URL(
	"./install.js",
	import.meta.url,
).href;

export function opfsSyncAccessAvailable(): boolean {
	return (
		"FileSystemFileHandle" in globalThis &&
		"createSyncAccessHandle" in globalThis.FileSystemFileHandle.prototype &&
		globalThis.navigator?.storage?.getDirectory instanceof Function
	);
}

export async function loadWasmSqliteProvider(
	options: InstallWasmSqliteOptions = {},
): Promise<SqliteProvider> {
	const sqlite3 = await sqlite3InitModule();
	if (options.opfs === false || !opfsSyncAccessAvailable())
		return createWasmSqliteProvider(sqlite3, {
			installModule: WASM_SQLITE_INSTALL_MODULE,
		});
	const pool = await sqlite3.installOpfsSAHPoolVfs({
		name: options.opfs?.name ?? "hobo-sahpool",
		initialCapacity: options.opfs?.capacity ?? 16,
	});
	await pool.reserveMinimumCapacity(options.opfs?.capacity ?? 16);
	return createWasmSqliteProvider(sqlite3, {
		vfs: pool.vfsName,
		installModule: WASM_SQLITE_INSTALL_MODULE,
	});
}

export async function installWasmSqlite(
	options: InstallWasmSqliteOptions = {},
): Promise<SqliteProvider> {
	const installed = installedSqliteProvider();
	if (installed) return installed;
	return installSqliteProvider(await loadWasmSqliteProvider(options), {
		ifAbsent: true,
	});
}
