import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { nodeSqliteProvider } from "@hobo/data-node-sqlite";

function openTracker(path: string) {
	const db = nodeSqliteProvider.open(path);
	db.exec(`
		CREATE TABLE IF NOT EXISTS issues (
			id INTEGER PRIMARY KEY,
			owner TEXT NOT NULL,
			subject TEXT NOT NULL,
			status TEXT NOT NULL CHECK (status IN ('open', 'done'))
		)
	`);
	return {
		create(owner: string, subject: string) {
			return db
				.prepare(
					"INSERT INTO issues (owner, subject, status) VALUES (?, ?, 'open')",
				)
				.run(owner, subject).lastInsertRowid;
		},
		list(owner: string) {
			return db
				.prepare(
					"SELECT id, subject, status FROM issues WHERE owner = ? ORDER BY id",
				)
				.all(owner);
		},
		setStatus(owner: string, id: number | bigint, status: "open" | "done") {
			return (
				db
					.prepare("UPDATE issues SET status = ? WHERE owner = ? AND id = ?")
					.run(status, owner, id).changes === 1
			);
		},
		[Symbol.dispose]() {
			db.close();
		},
	};
}

export function runIssueTrackerFixture() {
	const directory = mkdtempSync(join(tmpdir(), "hobo-issue-tracker-"));
	try {
		const path = join(directory, "tracker.sqlite");
		const owner = "fixture-owner";
		const visitor = "fixture-visitor";
		const history = [];
		{
			using tracker = openTracker(path);
			const id = tracker.create(owner, "Repair the drawer");
			history.push(tracker.list(owner));
			tracker.setStatus(owner, id, "done");
			history.push(tracker.list(owner));
			if (tracker.setStatus(visitor, id, "open"))
				throw new Error("Fixture update was not isolated");
			if (tracker.list(visitor).length)
				throw new Error("Fixture read was not isolated");
			tracker.setStatus(owner, id, "open");
		}
		{
			using reopened = openTracker(path);
			history.push(reopened.list(owner));
		}
		return { execution: "local-sqlite", history };
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
}

if (import.meta.main)
	console.log(JSON.stringify(runIssueTrackerFixture(), null, 2));
