import type { ReviewThreads } from "@hobo/ci-agent-core";
import { openSqlite } from "@hobo/core/sqlite";
import { z } from "zod";

export interface ReviewCheckpoint {
	previous?: ReviewThreads;
	next?: ReviewThreads;
}

export const unresolvedLimit = 4096;
const reviewLifetimeMs = 30 * 86400000;
const revision = z.string().regex(/^[a-f0-9]{40}$/);
const snapshot = z.object({
	baseSha: revision,
	headSha: revision,
	unresolved: z.array(z.string().regex(/^[a-f0-9]{64}$/)).max(unresolvedLimit),
});

const hint = z.object({ digest: z.string(), number: z.int().nonnegative() });

export function createEvidenceJournal(path: string) {
	const db = openSqlite(path);
	try {
		db.exec(`
        PRAGMA journal_mode = WAL;
        CREATE TABLE IF NOT EXISTS evidence_delivery(
            digest TEXT PRIMARY KEY, target TEXT NOT NULL, number INTEGER NOT NULL,
            received INTEGER NOT NULL, done INTEGER NOT NULL DEFAULT 0
        );
        CREATE INDEX IF NOT EXISTS evidence_pending ON evidence_delivery(target,done,received);
        CREATE TABLE IF NOT EXISTS evidence_active(
 target TEXT NOT NULL, number INTEGER NOT NULL, checked INTEGER NOT NULL,
 PRIMARY KEY(target,number)
 );
 CREATE TABLE IF NOT EXISTS evidence_cursor(
            target TEXT PRIMARY KEY, page INTEGER NOT NULL, due INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS evidence_threads(
            target TEXT PRIMARY KEY, snapshot TEXT NOT NULL, completed INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS evidence_review(
            target TEXT PRIMARY KEY, digest TEXT NOT NULL, completed INTEGER NOT NULL
        );
        `);
	} catch (error) {
		db.close();
		throw error;
	}
	const statement = (sql: string) => db.prepare(sql);
	return {
		offer(target: string, number: number, digest: string, time: number) {
			statement(
				"DELETE FROM evidence_delivery WHERE done=1 AND received<?",
			).run(time - 7 * 86400000);
			return (
				statement(
					"INSERT OR IGNORE INTO evidence_delivery(digest,target,number,received) SELECT ?,?,?,? WHERE (SELECT count(*) FROM evidence_delivery WHERE done=0)<4096",
				).run(digest, target, number, time).changes === 1
			);
		},
		pending(target: string) {
			return statement(
				"SELECT digest,number FROM evidence_delivery WHERE target=? AND done=0 ORDER BY received,rowid LIMIT 5",
			)
				.all(target)
				.map((row) => hint.parse(row));
		},
		acknowledge(digest: string) {
			statement("UPDATE evidence_delivery SET done=1 WHERE digest=?").run(
				digest,
			);
		},
		revisit(target: string) {
			return statement(
				"SELECT number FROM evidence_active WHERE target=? ORDER BY checked,rowid LIMIT 2",
			)
				.all(target)
				.map(
					(row) => z.object({ number: z.int().positive() }).parse(row).number,
				);
		},
		tracked(target: string, number: number, terminal: boolean, time: number) {
			if (terminal)
				statement(
					"DELETE FROM evidence_active WHERE target=? AND number=?",
				).run(target, number);
			else
				statement(
					"INSERT OR REPLACE INTO evidence_active(target,number,checked) VALUES(?,?,?)",
				).run(target, number, time);
		},
		cursor(target: string) {
			const row = statement(
				"SELECT page,due FROM evidence_cursor WHERE target=?",
			).get(target);
			return row
				? z.object({ page: z.int().positive(), due: z.int() }).parse(row)
				: { page: 1, due: 0 };
		},
		advance(target: string, page: number, due: number) {
			statement("INSERT OR REPLACE INTO evidence_cursor VALUES(?,?,?)").run(
				target,
				page,
				due,
			);
		},
		reviewed(target: string, digest: string, time: number) {
			return !!statement(
				"SELECT 1 FROM evidence_review WHERE target=? AND digest=? AND completed>?",
			).get(target, digest, time - reviewLifetimeMs);
		},
		checkpoint(
			target: string,
			repository: string,
			number: number,
			time: number,
		): ReviewCheckpoint {
			const row = statement(
				"SELECT snapshot FROM evidence_threads WHERE target=? AND completed>?",
			).get(target, time - reviewLifetimeMs);
			if (!row) return {};
			const state = snapshot.parse(JSON.parse(z.string().parse(row.snapshot)));
			return { previous: { repository, number, ...state } };
		},
		remember(
			target: string,
			digest: string,
			time: number,
			next?: ReviewThreads,
		) {
			db.exec("BEGIN IMMEDIATE");
			try {
				statement("DELETE FROM evidence_threads WHERE completed<=?").run(
					time - reviewLifetimeMs,
				);
				if (next)
					statement(
						"INSERT OR REPLACE INTO evidence_threads VALUES(?,?,?)",
					).run(target, JSON.stringify(snapshot.parse(next)), time);
				statement("DELETE FROM evidence_review WHERE completed<=?").run(
					time - reviewLifetimeMs,
				);
				statement("INSERT OR REPLACE INTO evidence_review VALUES(?,?,?)").run(
					target,
					digest,
					time,
				);
				db.exec("COMMIT");
			} catch (error) {
				db.exec("ROLLBACK");
				throw error;
			}
		},
		close: () => db.close(),
	};
}
