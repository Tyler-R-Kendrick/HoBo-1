import { copyFileSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { openSqlite } from "@hobo/core/sqlite";
import { expect, it, onTestFinished } from "vitest";
import { createEvidenceJournal } from "../src/evidence-journal.js";
import { maintainEvidenceJournal } from "../src/relay.js";

const day = 86400000;
const connection = { installationId: 1, repository: "acme/app_v1" };
const approved = {
	authorized: true,
	offline: true,
	revoked: true,
	held: false,
};
const boundary = {
	deliveries: 2,
	active: 1,
	cursors: 1,
	reviews: 1,
	threads: 1,
};
const empty = { deliveries: 0, active: 0, cursors: 0, reviews: 0, threads: 0 };

function setup(extended = true) {
	const dir = mkdtempSync(join(tmpdir(), "hobo-retention-"));
	const path = join(dir, "journal.db");
	const fixture = createEvidenceJournal(path);
	const adjacent = [
		{ ...connection, installationId: 11 },
		{ ...connection, repository: "acme/appXv1" },
		{ ...connection, repository: "acme/app_v10" },
		{ ...connection, repository: "acme/App_v1" },
	];
	const db = openSqlite(path);
	db.exec(
		"CREATE TABLE issue_mutations(key TEXT PRIMARY KEY); INSERT INTO issue_mutations VALUES('reserved'); CREATE TABLE owner_exceptions(key TEXT PRIMARY KEY); INSERT INTO owner_exceptions VALUES('retained')",
	);
	if (extended)
		db.exec(
			"CREATE TABLE IF NOT EXISTS evidence_threads(target TEXT PRIMARY KEY,snapshot TEXT NOT NULL,completed INTEGER NOT NULL)",
		);
	for (const [i, c] of [connection, ...adjacent].entries()) {
		const key = `${c.installationId}:/repos/${c.repository}`;
		const review = `${key}:review:9`;
		const digest = String(i).repeat(64);
		fixture.offer(key, 9, digest, day);
		fixture.acknowledge(digest);
		fixture.offer(key, 10, `f${digest.slice(1)}`, day);
		fixture.tracked(key, 9, false, day);
		fixture.advance(`${key}:review`, 2, day);
		fixture.remember(review, digest, day);
		if (extended)
			db.prepare("INSERT INTO evidence_threads VALUES(?,?,?)").run(
				review,
				"confidential-thread",
				day,
			);
	}
	db.close();
	fixture.close();
	const request = {
		path,
		connection,
		nowMs: 32 * day,
		check: () => approved,
		action: "export" as const,
	};
	return {
		dir,
		path,
		request,
		adjacent,
		cleanup: () => rmSync(dir, { recursive: true, force: true }),
	};
}

it("exports bounded metadata and reapplies a tombstone before restored data is activated", () => {
	const { dir, path, request, adjacent, cleanup } = setup();
	onTestFinished(cleanup);
	const restored = join(dir, "restored.db");
	copyFileSync(path, restored);
	const report = maintainEvidenceJournal(request);
	expect(report.counts).toEqual(boundary);
	expect(report.records?.cursors).toEqual([
		{ role: "review", page: 2, due: day },
	]);
	expect(report.records?.threads).toEqual([{ number: 9, completed: day }]);
	expect(JSON.stringify(report)).not.toContain("confidential-thread");
	for (const file of [path, restored]) {
		const erase = { ...request, path: file, action: "erase" as const };
		expect(maintainEvidenceJournal(erase).counts).toEqual(boundary);
		expect(maintainEvidenceJournal(erase).counts).toEqual(empty);
		expect(maintainEvidenceJournal({ ...request, path: file }).counts).toEqual(
			empty,
		);
		for (const target of adjacent)
			expect(
				maintainEvidenceJournal({ ...request, path: file, connection: target })
					.counts,
			).toEqual(boundary);
		const db = openSqlite(file, { readOnly: true });
		try {
			expect(db.prepare("SELECT key FROM issue_mutations").get()?.key).toBe(
				"reserved",
			);
			expect(db.prepare("SELECT key FROM owner_exceptions").get()?.key).toBe(
				"retained",
			);
		} finally {
			db.close();
		}
	}
});

it.each([true, false])(
	"expires only completed records, with thread support %s",
	(extended) => {
		const { request, cleanup } = setup(extended);
		onTestFinished(cleanup);
		const expire = (nowMs: number) =>
			maintainEvidenceJournal({ ...request, action: "expire", nowMs }).counts;
		expect(expire(8 * day)).toEqual(empty);
		expect(expire(31 * day - 1)).toEqual({ ...empty, deliveries: 1 });
		expect(expire(31 * day)).toEqual({
			...empty,
			reviews: 1,
			threads: Number(extended),
		});
		expect(expire(32 * day)).toEqual(empty);
		expect(maintainEvidenceJournal(request).counts).toEqual({
			...empty,
			deliveries: 1,
			active: 1,
			cursors: 1,
		});
	},
);

it("rolls back if access changes before commit and refuses hold, online, and unrevoked targets", () => {
	const { request, cleanup } = setup();
	onTestFinished(cleanup);
	for (const denial of [
		{ authorized: false },
		{ held: true },
		{ offline: false },
		{ revoked: false },
	]) {
		let checks = 0;
		const check = () =>
			++checks === 1 ? approved : { ...approved, ...denial };
		expect(() =>
			maintainEvidenceJournal({ ...request, action: "erase", check }),
		).toThrow("denied");
		expect(checks).toBe(2);
		expect(() => maintainEvidenceJournal({ ...request, check })).toThrow(
			"denied",
		);
		expect(maintainEvidenceJournal(request).counts).toEqual(boundary);
	}
	expect(() =>
		maintainEvidenceJournal({
			...request,
			connection: { ...connection, repository: "acme/*" },
		}),
	).toThrow();
	expect(() => maintainEvidenceJournal({ ...request, nowMs: NaN })).toThrow();
});

it("rejects malformed metadata without returning private contents", () => {
	const { request, path, cleanup } = setup();
	onTestFinished(cleanup);
	const db = openSqlite(path);
	try {
		db.exec("UPDATE evidence_delivery SET digest='private-data' WHERE rowid=1");
	} finally {
		db.close();
	}
	expect(() => maintainEvidenceJournal(request)).toThrow(
		/^Invalid evidence export$/,
	);
});
