import { lstatSync, realpathSync } from "node:fs";
import { dirname, isAbsolute, resolve } from "node:path";
import { openSqlite, sqliteProvider } from "@hobo/core/sqlite";

export async function withSqliteLease<T>(
	path: string,
	run: () => Promise<T>,
): Promise<T> {
	const provider = sqliteProvider();
	if (
		provider.storage !== "filesystem" ||
		!isAbsolute(path) ||
		resolve(path) !== path ||
		realpathSync(dirname(path)) !== dirname(path) ||
		!path.endsWith(".lease.sqlite")
	)
		throw new Error(
			"Use a dedicated local lease file below a canonical private directory",
		);
	const previous = lstatSync(path, { throwIfNoEntry: false });
	if (previous && (!previous.isFile() || previous.nlink !== 1))
		throw new Error("Inspect the lease path before retrying");
	const db = openSqlite(path, { timeout: 0 }, provider);
	try {
		try {
			db.exec("BEGIN IMMEDIATE");
		} catch {
			throw new Error(
				"Recovery lease unavailable. Check the owner and local storage before retrying.",
			);
		}
		try {
			return await run();
		} finally {
			db.exec("ROLLBACK");
		}
	} finally {
		db.close();
	}
}
