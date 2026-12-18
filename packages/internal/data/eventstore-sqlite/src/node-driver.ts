import {
	constants,
	copyFileSync,
	mkdirSync,
	mkdtempSync,
	realpathSync,
	rmSync,
	statSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { pathToFileURL } from "node:url";
import { isJsonString } from "@hobo/core/json";
import { openSqlite } from "@hobo/core/sqlite";
import { createSqliteConnectionDriver } from "./connection-driver.js";
import type { SqliteDriver } from "./driver.js";
import { inspectJournalSchema, JournalFormatError } from "./open.js";

export interface NodeSqliteDriverOptions {
	readonly path: string;
}

interface DatabaseSyncOpenOptions {
	readonly readBigInts?: boolean;
}

export function createNodeSqliteDriver(
	options: NodeSqliteDriverOptions,
): SqliteDriver {
	mkdirSync(dirname(options.path), { recursive: true });
	if (
		!fileState(options.path) &&
		["-wal", "-shm", "-journal"].some((suffix) =>
			fileState(options.path + suffix),
		)
	)
		throw new JournalFormatError("SQLite sidecars exist without a main file");
	const openOptions: DatabaseSyncOpenOptions = { readBigInts: true };
	const db = openSqlite(options.path, openOptions);
	try {
		const main = db
			.prepare("PRAGMA database_list")
			.all()
			.find((entry) => entry.name === "main");
		if (!isJsonString(main?.file) || main.file.length === 0)
			throw new TypeError(
				"native SQLite driver requires a persistent file; use the memory driver for ephemeral storage",
			);
		const path = realpathSync(main.file);
		const driver = createSqliteConnectionDriver(db, "node");
		return {
			...driver,
			previewJournal: () => previewNativeJournal(path),
		};
	} catch (error) {
		db.close();
		throw error;
	}
}

function fileState(path: string): string {
	const file = statSync(path, { bigint: true, throwIfNoEntry: false });
	return file ? `${file.dev}-${file.ino}-${file.size}-${file.ctimeNs}` : "";
}

function inspectReadonly(path: string, immutable: boolean): void {
	const url = pathToFileURL(path);
	url.search = immutable ? "mode=ro&immutable=1" : "mode=ro";
	const db = openSqlite(url.href, { readOnly: true });
	try {
		inspectJournalSchema(createSqliteConnectionDriver(db, "node"));
	} finally {
		db.close();
	}
}

function previewNativeJournal(path: string): void {
	const wal = `${path}-wal`;
	for (let attempt = 0; attempt < 3; attempt++) {
		const before = fileState(path);
		const walBefore = fileState(wal);
		if (fileState(`${path}-journal`))
			throw new JournalFormatError(
				"a rollback journal requires an offline integrity check",
			);
		if (!walBefore && fileState(`${path}-shm`))
			throw new JournalFormatError(
				"a shared-memory sidecar exists without its WAL",
			);
		try {
			if (walBefore) {
				const directory = mkdtempSync(
					join(tmpdir(), "hobo-schema-inspection-"),
				);
				try {
					const preview = join(directory, "journal.sqlite");
					copyFileSync(path, preview, constants.COPYFILE_FICLONE);
					copyFileSync(wal, `${preview}-wal`, constants.COPYFILE_FICLONE);
					inspectReadonly(preview, false);
				} finally {
					rmSync(directory, { recursive: true, force: true });
				}
			} else {
				inspectReadonly(path, true);
			}
		} catch (error) {
			if (before !== fileState(path) || walBefore !== fileState(wal)) continue;
			if (error instanceof JournalFormatError) throw error;
			throw new JournalFormatError(
				`read-only schema inspection failed: ${String(error)}`,
			);
		}
		if (before === fileState(path) && walBefore === fileState(wal)) return;
	}
	throw new JournalFormatError(
		"database changed during schema inspection; retry after writers are idle",
	);
}
