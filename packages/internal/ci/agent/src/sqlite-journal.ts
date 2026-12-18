import { fromJsonString, toJsonString } from "@bufbuild/protobuf";
import { openSqlite } from "@hobo/core/sqlite";
import { z } from "zod";
import { type AgentEvent, AgentEventSchema } from "./_generated/agent_pb.js";
import {
	type AgentJournal,
	checkedKey,
	eventKey,
	eventTokens,
	SETTLING_EVENT_TYPES,
} from "./journal.js";

const Row = z.object({ body: z.string() });
const Total = z.object({ tokens: z.number().nullable() });

export function createSqliteJournal(
	path: string,
): AgentJournal & { close(): void } {
	const db = openSqlite(path);
	db.exec(`
		PRAGMA journal_mode = WAL;
		CREATE TABLE IF NOT EXISTS agent_events (
			position INTEGER PRIMARY KEY AUTOINCREMENT,
			id TEXT NOT NULL UNIQUE,
			type TEXT NOT NULL,
			at TEXT NOT NULL,
			repository TEXT NOT NULL,
			key TEXT NOT NULL,
			tokens INTEGER NOT NULL,
			body TEXT NOT NULL
		);
		CREATE INDEX IF NOT EXISTS agent_events_key ON agent_events (key, position);
		CREATE INDEX IF NOT EXISTS agent_events_latest ON agent_events (repository, type, position);
	`);
	const decode = (row: ReturnType<typeof Row.parse>): AgentEvent =>
		fromJsonString(AgentEventSchema, row.body);
	const one = (sql: string, ...values: (string | number)[]) => {
		const row = db.prepare(sql).get(...values);
		return row === undefined ? undefined : decode(Row.parse(row));
	};
	return {
		async append(event) {
			db.prepare(
				`INSERT OR IGNORE INTO agent_events (id, type, at, repository, key, tokens, body)
				 VALUES (?, ?, ?, ?, ?, ?, ?)`,
			).run(
				event.id,
				event.type,
				event.at,
				event.repository,
				eventKey(event),
				eventTokens(event),
				toJsonString(AgentEventSchema, event),
			);
		},
		async has(key) {
			return (
				key !== "" &&
				db
					.prepare("SELECT 1 FROM agent_events WHERE key = ? LIMIT 1")
					.get(key) !== undefined
			);
		},
		async settled(key) {
			const placeholders = SETTLING_EVENT_TYPES.map(() => "?").join(", ");
			return one(
				`SELECT body FROM agent_events WHERE key = ? AND type IN (${placeholders}) ORDER BY position LIMIT 1`,
				key,
				...SETTLING_EVENT_TYPES,
			)?.resolution;
		},
		async tokensSince(since) {
			const row = db
				.prepare("SELECT SUM(tokens) AS tokens FROM agent_events WHERE at >= ?")
				.get(since);
			return Total.parse(row).tokens ?? 0;
		},
		async latest(repository, type) {
			return one(
				"SELECT body FROM agent_events WHERE repository = ? AND type = ? ORDER BY position DESC LIMIT 1",
				repository,
				type,
			);
		},
		async latestChecked(resolutionKey) {
			return one(
				"SELECT body FROM agent_events WHERE key = ? ORDER BY position DESC LIMIT 1",
				checkedKey(resolutionKey),
			);
		},
		async recent(repository, type, since) {
			return db
				.prepare(
					"SELECT body FROM agent_events WHERE repository = ? AND type = ? AND at >= ? ORDER BY position",
				)
				.all(repository, type, since)
				.map((row) => decode(Row.parse(row)));
		},
		async events() {
			return db
				.prepare("SELECT body FROM agent_events ORDER BY position")
				.all()
				.map((row) => decode(Row.parse(row)));
		},
		close() {
			db.close();
		},
	};
}
