import { spawn } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Worker } from "node:worker_threads";
import {
	installedSqliteProvider,
	installSqliteProvider,
	openSqlite,
	type SqliteConnection,
	type SqliteProvider,
	SqliteProviderMissingError,
	SqliteProviderNotTransferableError,
	sqliteProvider,
	sqliteProviderInstallModule,
	uninstallSqliteProvider,
} from "@hobo/core/sqlite";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import {
	installNodeSqlite,
	NODE_SQLITE_PROVIDER_ID,
	nodeSqliteProvider,
} from "../src/index.js";

let directory = "";
const file = (name: string) => join(directory, name);

beforeEach(() => {
	directory = mkdtempSync(join(tmpdir(), "hobo-node-sqlite-"));
	uninstallSqliteProvider();
});

afterEach(() => {
	uninstallSqliteProvider();
	rmSync(directory, { recursive: true, force: true });
});

function using<T>(db: SqliteConnection, use: (db: SqliteConnection) => T): T {
	try {
		return use(db);
	} finally {
		db.close();
	}
}

describe("provider installation", () => {
	it("refuses to open a database before any provider is installed", () => {
		expect(installedSqliteProvider()).toBeUndefined();
		expect(() => openSqlite(":memory:")).toThrow(SqliteProviderMissingError);
	});

	it("installs node:sqlite as the default and keeps a provider installed before it", () => {
		const other: SqliteProvider = { ...nodeSqliteProvider, id: "other" };
		installSqliteProvider(other);
		expect(installNodeSqlite()).toBe(other);
		expect(sqliteProvider().id).toBe("other");
		uninstallSqliteProvider();
		expect(installNodeSqlite().id).toBe(NODE_SQLITE_PROVIDER_ID);
	});

	it("routes openSqlite through the installed provider unless one is injected", () => {
		const opened: string[] = [];
		const counting: SqliteProvider = {
			...nodeSqliteProvider,
			id: "counting",
			open(location, options) {
				opened.push(location);
				return nodeSqliteProvider.open(location, options);
			},
		};
		installSqliteProvider(counting);
		using(openSqlite(":memory:"), () => undefined);
		using(openSqlite(":memory:", {}, nodeSqliteProvider), () => undefined);
		expect(opened).toEqual([":memory:"]);
	});

	it("names a module that installs the same provider in a worker thread", async () => {
		const built: { nodeSqliteProvider: SqliteProvider } = await import(
			"../dist/index.js"
		);
		const worker = new Worker(
			`const { parentPort, workerData } = require("node:worker_threads");
			require(workerData.install);
			const db = globalThis.hoboSqliteProvider.open(":memory:");
			parentPort.postMessage([globalThis.hoboSqliteProvider.id, db.prepare("SELECT 7 AS v").get().v]);
			db.close();`,
			{
				eval: true,
				workerData: {
					install: fileURLToPath(
						sqliteProviderInstallModule(built.nodeSqliteProvider),
					),
				},
			},
		);
		const reply = await new Promise((resolve, reject) => {
			worker.once("message", resolve);
			worker.once("error", reject);
		});
		await worker.terminate();
		expect(reply).toEqual([NODE_SQLITE_PROVIDER_ID, 7]);
	});

	it("refuses to hand a worker a provider that names no install module", () => {
		const local: SqliteProvider = {
			id: "local-only",
			open: nodeSqliteProvider.open,
			backup: nodeSqliteProvider.backup,
		};
		expect(() => sqliteProviderInstallModule(local)).toThrow(
			SqliteProviderNotTransferableError,
		);
	});
});

describe("nodeSqliteProvider", () => {
	it("persists to a file and reopens it", () => {
		using(nodeSqliteProvider.open(file("a.db")), (db) =>
			db.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('kept')"),
		);
		using(nodeSqliteProvider.open(file("a.db")), (db) =>
			expect(db.prepare("SELECT v FROM t").get()).toEqual({ v: "kept" }),
		);
	});

	it("reads integers as numbers unless asked for bigints, per connection or statement", () => {
		using(nodeSqliteProvider.open(":memory:"), (db) => {
			const statement = db.prepare("SELECT 9007199254740993 AS v");
			expect(statement.sourceSQL).toBe("SELECT 9007199254740993 AS v");
			expect(() => statement.get()).toThrow();
			statement.setReadBigInts(true);
			expect(statement.get()).toEqual({ v: 9007199254740993n });
		});
		using(nodeSqliteProvider.open(":memory:", { readBigInts: true }), (db) =>
			expect(db.prepare("SELECT 1 AS v").get()).toEqual({ v: 1n }),
		);
	});

	it("opens read-only connections that refuse writes", () => {
		using(nodeSqliteProvider.open(file("ro.db")), (db) =>
			db.exec("CREATE TABLE t (v)"),
		);
		using(nodeSqliteProvider.open(file("ro.db"), { readOnly: true }), (db) =>
			expect(() => db.exec("INSERT INTO t VALUES (1)")).toThrow(/readonly/),
		);
	});

	it("honours the busy timeout against a writer in another process", async () => {
		const path = file("locked.db");
		using(nodeSqliteProvider.open(path), (db) =>
			db.exec("PRAGMA journal_mode = WAL; CREATE TABLE t (v)"),
		);
		const holder = spawn(
			process.execPath,
			[
				"-e",
				`const { DatabaseSync } = require("node:sqlite");
				const db = new DatabaseSync(${JSON.stringify(path)});
				db.exec("BEGIN IMMEDIATE; INSERT INTO t VALUES (1)");
				process.stdout.write("locked\\n");
				process.stdin.once("data", () => { db.exec("COMMIT"); db.close(); process.exit(0); });`,
			],
			{ stdio: ["pipe", "pipe", "inherit"] },
		);
		await new Promise((resolve) => holder.stdout.once("data", resolve));
		const db = nodeSqliteProvider.open(path, { timeout: 30 });
		try {
			const started = performance.now();
			expect(() => db.exec("BEGIN IMMEDIATE")).toThrow(/locked/);
			expect(performance.now() - started).toBeGreaterThanOrEqual(25);
			const exited = new Promise((resolve) => holder.once("exit", resolve));
			holder.stdin.write("go\n");
			await exited;
			expect(db.prepare("SELECT count(*) AS n FROM t").get()).toEqual({ n: 1 });
		} finally {
			db.close();
		}
	});

	it("backs up an open connection to a file that passes integrity_check", async () => {
		const db = nodeSqliteProvider.open(file("src.db"));
		try {
			db.exec("CREATE TABLE t (v); INSERT INTO t VALUES (1), (2)");
			expect(
				await nodeSqliteProvider.backup(db, file("copy.db")),
			).toBeGreaterThan(0);
		} finally {
			db.close();
		}
		using(
			nodeSqliteProvider.open(file("copy.db"), { readOnly: true }),
			(copy) => {
				expect(copy.prepare("PRAGMA integrity_check").get()).toEqual({
					integrity_check: "ok",
				});
				expect(copy.prepare("SELECT count(*) AS n FROM t").get()).toEqual({
					n: 2,
				});
			},
		);
	});

	it("refuses to back up a connection another provider opened", () => {
		const foreign: SqliteConnection = {
			exec() {},
			prepare() {
				throw new Error("unused");
			},
			close() {},
		};
		expect(() => nodeSqliteProvider.backup(foreign, file("x.db"))).toThrow(
			TypeError,
		);
	});
});
