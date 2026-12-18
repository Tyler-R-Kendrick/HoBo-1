import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { afterEach, describe, expect, it } from "vitest";

import { createActorLocalJournal } from "../src/journal.js";
import { RivetJournalError } from "../src/types.js";

const dirs: string[] = [];
const open: Array<{ close: () => void }> = [];

afterEach(() => {
	for (const handle of open.splice(0)) {
		try {
			handle.close();
		} catch {}
	}
	for (const dir of dirs.splice(0))
		rmSync(dir, { recursive: true, force: true });
});

function journalOnDisk() {
	const dir = mkdtempSync(join(tmpdir(), "hobo-rivet-journal-"));
	dirs.push(dir);
	const path = join(dir, "journal.sqlite");
	const journal = createActorLocalJournal(path);
	open.push(journal);
	const raw = new DatabaseSync(path);
	open.push(raw);
	return { journal, raw };
}

const fact = (overrides: { readonly [field: string]: string } = {}) => ({
	eventId: "evt-1",
	type: "actor.started",
	payload: new Uint8Array([1, 2, 3]),
	metadataJson: "{}",
	tenant: "tenant-a",
	...overrides,
});

describe("optional fact fields", () => {
	it("omits causation, correlation, project and lane when unset", () => {
		const { journal } = journalOnDisk();
		journal.append("stream-1", 0, [fact()]);
		const [record] = journal.readFacts("stream-1");
		expect(record).toStrictEqual({
			seq: 1,
			eventId: "evt-1",
			type: "actor.started",
			payload: new Uint8Array([1, 2, 3]),
			metadataJson: "{}",
			tenant: "tenant-a",
		});
	});

	it("carries each one back when set", () => {
		const { journal } = journalOnDisk();
		journal.append("stream-1", 0, [
			fact({
				causationId: "cmd-1",
				correlationId: "trace-1",
				project: "proj-a",
				lane: "lane-a",
			}),
		]);
		expect(journal.readFacts("stream-1")[0]).toMatchObject({
			causationId: "cmd-1",
			correlationId: "trace-1",
			project: "proj-a",
			lane: "lane-a",
		});
	});

	it("carries them back independently", () => {
		const { journal } = journalOnDisk();
		journal.append("stream-1", 0, [fact({ correlationId: "trace-1" })]);
		const [record] = journal.readFacts("stream-1");
		expect(record).toMatchObject({ correlationId: "trace-1" });
		expect(record).not.toHaveProperty("causationId");
		expect(record).not.toHaveProperty("project");
		expect(record).not.toHaveProperty("lane");
	});

	it("reads from an explicit sequence", () => {
		const { journal } = journalOnDisk();
		journal.append("stream-1", 0, [
			fact({ eventId: "evt-1" }),
			fact({ eventId: "evt-2" }),
			fact({ eventId: "evt-3" }),
		]);
		expect(
			journal.readFacts("stream-1", 2).map((r) => r.eventId),
		).toStrictEqual(["evt-2", "evt-3"]);
	});
});

describe("stored stream heads", () => {
	it("initializes an unclaimed head and preserves a 64-bit owner epoch on read", () => {
		const { journal, raw } = journalOnDisk();
		expect(journal.head("stream-1")).toEqual({ revision: 0, ownerEpoch: 0n });
		const epoch = 9007199254740993n;
		raw
			.prepare("UPDATE hobo_actor_head SET owner_epoch = ? WHERE stream_id = ?")
			.run(epoch, "stream-1");
		expect(journal.head("stream-1")).toEqual({
			revision: 0,
			ownerEpoch: epoch,
		});
	});

	it("refuses an existing journal whose ownership head is missing", () => {
		const { journal, raw } = journalOnDisk();
		journal.append("stream-1", 0, [fact()]);
		raw
			.prepare("DELETE FROM hobo_actor_head WHERE stream_id = ?")
			.run("stream-1");
		expect(() => journal.head("stream-1")).toThrow(RivetJournalError);
		expect(() =>
			journal.append("stream-1", 0, [fact({ eventId: "another" })]),
		).toThrow(RivetJournalError);
		expect(journal.readFacts("stream-1")).toHaveLength(1);
		expect(
			raw
				.prepare("SELECT 1 FROM hobo_actor_head WHERE stream_id=?")
				.get("stream-1"),
		).toBeUndefined();
	});

	for (const column of ["revision", "owner_epoch"] as const) {
		it.each(["invalid", -1, 7.5])(
			`refuses a malformed ${column} before a write (%s)`,
			(value) => {
				const { journal, raw } = journalOnDisk();
				journal.head("stream-1");
				raw
					.prepare(
						`UPDATE hobo_actor_head SET ${column} = ? WHERE stream_id = ?`,
					)
					.run(value, "stream-1");
				expect(() => journal.head("stream-1")).toThrow(RivetJournalError);
				expect(() => journal.append("stream-1", 0, [fact()])).toThrow(
					RivetJournalError,
				);
				expect(() =>
					journal.commitCommand({
						streamId: "stream-1",
						commandId: "c",
						expectedRevision: 0,
						facts: [fact()],
					}),
				).toThrow(RivetJournalError);
				expect(journal.readFacts("stream-1")).toEqual([]);
			},
		);
	}
});

describe("a payload that is not a blob", () => {
	it("refuses rather than guessing an encoding", () => {
		const { journal, raw } = journalOnDisk();
		journal.append("stream-1", 0, [fact()]);
		raw
			.prepare(`UPDATE hobo_events SET payload = ? WHERE stream_id = ?`)
			.run("not bytes", "stream-1");
		expect(() => journal.readFacts("stream-1")).toThrow(RivetJournalError);
	});

	it("says the payload must be a blob", () => {
		const { journal, raw } = journalOnDisk();
		journal.append("stream-1", 0, [fact()]);
		raw
			.prepare(`UPDATE hobo_events SET payload = ? WHERE stream_id = ?`)
			.run(42 as never, "stream-1");
		expect(() => journal.readFacts("stream-1")).toThrow(/must be a blob/);
	});

	it("classifies it as a parse failure, not a storage one", () => {
		const { journal, raw } = journalOnDisk();
		journal.append("stream-1", 0, [fact()]);
		raw
			.prepare(`UPDATE hobo_events SET payload = ? WHERE stream_id = ?`)
			.run("not bytes", "stream-1");
		try {
			journal.readFacts("stream-1");
			expect.unreachable("readFacts should have refused");
		} catch (error) {
			expect((error as RivetJournalError).code).toBe("PARSE");
		}
	});
});

describe("inbox statuses", () => {
	const accepted = (journal: ReturnType<typeof createActorLocalJournal>) => {
		journal.acceptCommand({
			streamId: "stream-1",
			commandId: "cmd-1",
			digest: "sha256:abc",
			commandType: "actor.start",
			payloadJson: "{}",
			expectedRevision: 0,
		});
		return journal;
	};

	it("reads back the status a fresh command is persisted with", () => {
		const { journal } = journalOnDisk();
		expect(accepted(journal).loadCommand("stream-1", "cmd-1")?.status).toBe(
			"persisted",
		);
	});

	for (const status of [
		"processing",
		"committed",
		"completed",
		"failed-retryable",
		"failed-terminal",
	] as const) {
		it(`accepts \`${status}\``, () => {
			const { journal, raw } = journalOnDisk();
			accepted(journal);
			raw
				.prepare(`UPDATE hobo_inbox SET status = ? WHERE command_id = ?`)
				.run(status, "cmd-1");
			expect(journal.loadCommand("stream-1", "cmd-1")?.status).toBe(status);
		});
	}

	it("refuses a status outside the set", () => {
		const { journal, raw } = journalOnDisk();
		accepted(journal);
		raw
			.prepare(`UPDATE hobo_inbox SET status = ? WHERE command_id = ?`)
			.run("half-done", "cmd-1");
		expect(() => journal.loadCommand("stream-1", "cmd-1")).toThrow(
			/invalid inbox status half-done/,
		);
	});

	it("refuses a null status", () => {
		const { journal, raw } = journalOnDisk();
		accepted(journal);
		raw.exec(`PRAGMA writable_schema = ON`);
		raw
			.prepare(`UPDATE hobo_inbox SET status = '' WHERE command_id = ?`)
			.run("cmd-1");
		expect(() => journal.loadCommand("stream-1", "cmd-1")).toThrow(
			/invalid inbox status/,
		);
	});

	it("omits resultJson until the command completes", () => {
		const { journal } = journalOnDisk();
		expect(
			accepted(journal).loadCommand("stream-1", "cmd-1"),
		).not.toHaveProperty("resultJson");
	});

	it("carries resultJson once it does", () => {
		const { journal } = journalOnDisk();
		accepted(journal);
		journal.completeCommand("stream-1", "cmd-1", '{"ok":true}');
		expect(journal.loadCommand("stream-1", "cmd-1")).toMatchObject({
			status: "completed",
			resultJson: '{"ok":true}',
		});
	});

	it("coerces an attempt count stored as text", () => {
		const { journal, raw } = journalOnDisk();
		accepted(journal);
		raw
			.prepare(`UPDATE hobo_inbox SET attempt = ? WHERE command_id = ?`)
			.run("3", "cmd-1");
		expect(journal.loadCommand("stream-1", "cmd-1")?.attempt).toBe(3);
	});

	it("coerces an expected revision stored as text", () => {
		const { journal, raw } = journalOnDisk();
		accepted(journal);
		raw
			.prepare(
				`UPDATE hobo_inbox SET expected_revision = ? WHERE command_id = ?`,
			)
			.run("4", "cmd-1");
		expect(journal.loadCommand("stream-1", "cmd-1")?.expectedRevision).toBe(4);
	});
});
