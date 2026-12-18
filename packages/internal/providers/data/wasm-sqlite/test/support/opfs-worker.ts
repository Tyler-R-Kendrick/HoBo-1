import { isJsonBigInt } from "@hobo/core/json";
import type { SqliteConnection, SqliteOutputValue } from "@hobo/core/sqlite";
import pact from "../../contracts/sqlite-provider-port.pact.json";
import { loadWasmSqliteProvider } from "../../src/index.js";

type PactValue = string | number | null | { bigint: string } | { hex: string };

const hex = (bytes: Uint8Array) =>
	Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");

function toInput(value: PactValue) {
	if (!(value instanceof Object)) return value;
	if ("bigint" in value) return BigInt(value.bigint);
	return Uint8Array.from(value.hex.match(/../g) ?? [], (pair) =>
		Number.parseInt(pair, 16),
	);
}

function toPact(value: SqliteOutputValue): PactValue {
	if (isJsonBigInt(value)) return { bigint: value.toString() };
	if (value instanceof Uint8Array) return { hex: hex(value) };
	return value;
}

async function replayPact() {
	const provider = await loadWasmSqliteProvider({
		opfs: { name: "hobo-pact" },
	});
	const location = `/pact-${crypto.randomUUID()}.sqlite`;
	const first = provider.open(location, { readBigInts: true });
	let second: SqliteConnection | undefined;
	const results = [];
	for (const { description, request } of pact.interactions) {
		let connection = first;
		if (request.connection === "second") {
			second ??= provider.open(location, { timeout: 20 });
			first.exec("BEGIN IMMEDIATE");
			connection = second;
		}
		const params = (request.params ?? []).map((value) =>
			toInput(value as PactValue),
		);
		try {
			if (request.operation === "exec") {
				connection.exec(request.sql);
				results.push({ description, rows: [] });
			} else {
				const statement = connection.prepare(request.sql);
				if (request.operation === "run")
					results.push({
						description,
						changes: Number(statement.run(...params).changes),
					});
				else {
					const rows =
						request.operation === "get"
							? [statement.get(...params)].filter((row) => row !== undefined)
							: statement.all(...params);
					results.push({
						description,
						rows: rows.map((row) =>
							Object.fromEntries(
								Object.entries(row).map(([key, value]) => [key, toPact(value)]),
							),
						),
					});
				}
			}
		} catch (error) {
			results.push({ description, error: String(error) });
		} finally {
			if (request.connection === "second") first.exec("ROLLBACK");
		}
	}
	second?.close();
	first.close();
	return { storage: provider.storage, results };
}

async function durability(phase: string) {
	const provider = await loadWasmSqliteProvider({
		opfs: { name: "hobo-durability" },
	});
	const db = provider.open("/durable.sqlite", { readBigInts: true });
	db.exec("PRAGMA journal_mode = WAL; PRAGMA synchronous = FULL");
	const journalMode = db.prepare("PRAGMA journal_mode").get()?.journal_mode;
	if (phase === "write") {
		db.exec(
			"CREATE TABLE IF NOT EXISTS facts (id INTEGER PRIMARY KEY, body BLOB NOT NULL) STRICT",
		);
		db.prepare("INSERT INTO facts (body) VALUES (?)").run(
			new Uint8Array([1, 2, 3]),
		);
		return { journalMode, written: true };
	}
	const rows = db
		.prepare("SELECT id, body FROM facts")
		.all()
		.map((row) => ({ id: String(row.id), body: toPact(row.body ?? null) }));
	const backupPages = await provider.backup(db, "/durable-copy.sqlite");
	db.close();
	return { journalMode, rows, backupPages };
}

const phase = new URL(self.location.href).searchParams.get("phase") ?? "";
const result = phase === "pact" ? await replayPact() : await durability(phase);
postMessage(JSON.parse(JSON.stringify(result)));
