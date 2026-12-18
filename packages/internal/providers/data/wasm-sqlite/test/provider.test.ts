import {
	installedSqliteProvider,
	installSqliteProvider,
	type SqliteProvider,
	uninstallSqliteProvider,
} from "@hobo/core/sqlite";
import sqlite3InitModule from "@sqlite.org/sqlite-wasm";
import { afterEach, describe, expect, it } from "vitest";
import {
	createWasmSqliteProvider,
	installWasmSqlite,
	loadWasmSqliteProvider,
	opfsSyncAccessAvailable,
	WASM_SQLITE_INSTALL_MODULE,
	WASM_SQLITE_PROVIDER_ID,
} from "../src/index.js";

const provider = await loadWasmSqliteProvider();
const sqlite3 = await sqlite3InitModule();
const withCache = (statementCacheSize: number) =>
	createWasmSqliteProvider(sqlite3, { statementCacheSize });
let counter = 0;
const location = () => `/unit-${++counter}.sqlite`;
const previous = installedSqliteProvider();

afterEach(() => {
	if (previous) installSqliteProvider(previous);
	else uninstallSqliteProvider();
});

describe("the sqlite-wasm provider outside a browser worker", () => {
	it("keeps databases in wasm memory and names its install module", () => {
		expect(opfsSyncAccessAvailable()).toBe(false);
		expect(provider.id).toBe(WASM_SQLITE_PROVIDER_ID);
		expect(provider.storage).toBe("memory");
		expect(provider.installModule).toBe(WASM_SQLITE_INSTALL_MODULE);
		expect(WASM_SQLITE_INSTALL_MODULE.endsWith("/install.js")).toBe(true);
	});

	it("returns safe integers as numbers and refuses to round an unsafe one", () => {
		const db = provider.open(":memory:");
		expect(db.prepare("SELECT 42 AS v").get()).toEqual({ v: 42 });
		expect(() => db.prepare("SELECT 9007199254740993 AS v").get()).toThrow(
			RangeError,
		);
		const statement = db.prepare(
			"SELECT 9007199254740993 AS v, 1.5 AS f, NULL AS n, 'x' AS s",
		);
		statement.setReadBigInts(true);
		expect(statement.get()).toEqual({
			v: 9007199254740993n,
			f: 1.5,
			n: null,
			s: "x",
		});
		db.close();
	});

	it("reports changes and the last rowid, as bigint when reading big integers", () => {
		const db = provider.open(location(), { readBigInts: true });
		db.exec("CREATE TABLE t (id INTEGER PRIMARY KEY, b BLOB)");
		const insert = db.prepare("INSERT INTO t (b) VALUES (?)");
		expect(insert.run(new Uint8Array([1, 2]))).toEqual({
			changes: 1,
			lastInsertRowid: 1n,
		});
		expect(insert.run(null)).toEqual({ changes: 1, lastInsertRowid: 2n });
		expect(
			db.prepare("UPDATE t SET b = ?").run(new Uint8Array([9])).changes,
		).toBe(2);
		expect(db.prepare("SELECT id, b FROM t ORDER BY id").all()).toEqual([
			{ id: 1n, b: new Uint8Array([9]) },
			{ id: 2n, b: new Uint8Array([9]) },
		]);
		db.close();
	});

	it("rebinds a statement on each call and returns undefined past the last row", () => {
		const db = provider.open(":memory:");
		db.exec(
			"CREATE TABLE t (k TEXT PRIMARY KEY, v INTEGER); INSERT INTO t VALUES ('a', 1), ('b', 2)",
		);
		const find = db.prepare("SELECT v FROM t WHERE k = ?");
		expect(find.sourceSQL).toBe("SELECT v FROM t WHERE k = ?");
		expect(find.get("a")).toEqual({ v: 1 });
		expect(find.get("b")).toEqual({ v: 2 });
		expect(find.get("c")).toBeUndefined();
		db.close();
	});

	it("re-prepares a statement its cache has evicted", () => {
		const small = withCache(1);
		const db = small.open(":memory:");
		const first = db.prepare("SELECT 1 AS v");
		db.prepare("SELECT 2 AS v").get();
		db.prepare("SELECT 3 AS v").get();
		expect(first.get()).toEqual({ v: 1 });
		db.close();
	});

	it("refuses writes on a read-only connection", () => {
		const path = location();
		const writer = provider.open(path);
		writer.exec("CREATE TABLE t (v INTEGER)");
		writer.close();
		const reader = provider.open(path, { readOnly: true });
		expect(() => reader.exec("INSERT INTO t VALUES (1)")).toThrow(/readonly/);
		reader.close();
	});

	it("backs a database up with VACUUM INTO and reports its page count", async () => {
		const db = provider.open(location());
		db.exec("CREATE TABLE t (v TEXT); INSERT INTO t VALUES ('it''s')");
		const copy = `/backup-${counter}'s.sqlite`;
		expect(await provider.backup(db, copy)).toBeGreaterThan(0);
		const restored = provider.open(copy);
		expect(restored.prepare("SELECT v FROM t").get()).toEqual({ v: "it's" });
		restored.close();
		db.close();
	});

	it("only backs up its own connections", async () => {
		const other = withCache(4);
		const db = other.open(":memory:");
		await expect(provider.backup(db, "/elsewhere.sqlite")).rejects.toThrow(
			TypeError,
		);
		db.close();
	});

	it("installs itself only when no provider is installed", async () => {
		const existing: SqliteProvider = { ...provider, id: "existing" };
		installSqliteProvider(existing);
		expect(await installWasmSqlite()).toBe(existing);
		uninstallSqliteProvider();
		expect((await installWasmSqlite({ opfs: false })).id).toBe(
			WASM_SQLITE_PROVIDER_ID,
		);
		expect(installedSqliteProvider()?.id).toBe(WASM_SQLITE_PROVIDER_ID);
	});
});
