import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isJsonBigInt } from "@hobo/core/json";
import type {
	SqliteConnection,
	SqliteInputValue,
	SqliteOutputValue,
} from "@hobo/core/sqlite";
import { afterAll, describe, expect, it } from "vitest";
import { nodeSqliteProvider } from "../src/index.js";

type PactValue = string | number | null | { bigint: string } | { hex: string };

interface Interaction {
	readonly description: string;
	readonly request: {
		readonly operation: "exec" | "run" | "get" | "all";
		readonly connection?: "second";
		readonly sql: string;
		readonly params?: readonly PactValue[];
	};
	readonly response: {
		readonly rows?: readonly Record<string, PactValue>[];
		readonly changes?: number;
		readonly error?: string;
	};
}

const pact: { interactions: Interaction[] } = JSON.parse(
	readFileSync(
		new URL("./sqlite-provider-port.pact.json", import.meta.url),
		"utf8",
	),
);

function toInput(value: PactValue): SqliteInputValue {
	if (!(value instanceof Object)) return value;
	if ("bigint" in value) return BigInt(value.bigint);
	return Uint8Array.from(Buffer.from(value.hex, "hex"));
}

function toPact(value: SqliteOutputValue): PactValue {
	if (isJsonBigInt(value)) return { bigint: value.toString() };
	if (value instanceof Uint8Array)
		return { hex: Buffer.from(value).toString("hex") };
	return value;
}

const directory = mkdtempSync(join(tmpdir(), "hobo-node-sqlite-pact-"));
const path = join(directory, "pact.sqlite");
let first: SqliteConnection | undefined;
let second: SqliteConnection | undefined;

afterAll(() => {
	first?.close();
	second?.close();
	rmSync(directory, { recursive: true, force: true });
});

describe("sqlite-provider-port pact replayed against nodeSqliteProvider", () => {
	for (const interaction of pact.interactions) {
		it(interaction.description, () => {
			first ??= nodeSqliteProvider.open(path, { readBigInts: true });
			const { request, response } = interaction;
			let connection = first;
			if (request.connection === "second") {
				second ??= nodeSqliteProvider.open(path, { timeout: 20 });
				first.exec("BEGIN IMMEDIATE");
				connection = second;
			}
			const params = (request.params ?? []).map(toInput);
			const act = () => {
				if (request.operation === "exec") {
					connection.exec(request.sql);
					return [];
				}
				const statement = connection.prepare(request.sql);
				if (request.operation === "run") return statement.run(...params);
				if (request.operation === "get") {
					const row = statement.get(...params);
					return row ? [row] : [];
				}
				return statement.all(...params);
			};
			try {
				if (response.error !== undefined) {
					expect(act).toThrow(response.error);
					return;
				}
				const result = act();
				if (Array.isArray(result))
					expect(
						result.map((row) =>
							Object.fromEntries(
								Object.entries(row).map(([key, value]) => [key, toPact(value)]),
							),
						),
					).toEqual(response.rows);
				else expect(Number(result.changes)).toBe(response.changes);
			} finally {
				if (request.connection === "second") first.exec("ROLLBACK");
			}
		});
	}
});
