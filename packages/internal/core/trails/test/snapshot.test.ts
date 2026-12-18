import { createHash, generateKeySync } from "node:crypto";
import {
	mkdtempSync,
	readdirSync,
	readFileSync,
	rmSync,
	writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";
import { withSqliteLease } from "@hobo/data-sqlite";
import { expect, it } from "vitest";
import { scheduledBackups } from "../src/recovery/snapshot.js";

it("proves sealed database and attachment restores before expiring older copies", async ({
	onTestFinished,
}) => {
	const home = mkdtempSync(join(tmpdir(), "backups-"));
	onTestFinished(() => rmSync(home, { recursive: true, force: true }));
	const vault = join(home, "offsite"),
		scratch = join(home, "drills");
	const dbfile = join(home, "shop.db");
	const photo = Buffer.from("sample receipt");
	const digest = createHash("sha256").update(photo).digest("hex");
	const source = new DatabaseSync(dbfile);
	source.exec(
		"CREATE TABLE receipt (id INTEGER PRIMARY KEY,sha TEXT NOT NULL)",
	);
	source.prepare("INSERT INTO receipt VALUES (?,?)").run(7, digest);
	source.close();
	const bytes = readFileSync(dbfile);
	const capture = async () => [
		{ path: "shop.db", bytes: readFileSync(dbfile) },
		{ path: "files/photo", bytes: photo },
	];
	let tick = 10,
		valid = true,
		delay = 1,
		readable = true;
	const key = generateKeySync("aes", { length: 256 });
	const appRead = (home: string) => {
		const db = new DatabaseSync(join(home, "shop.db"), { readOnly: true });
		try {
			const row = db.prepare("SELECT sha FROM receipt WHERE id=7").get();
			return (
				row?.sha ===
				createHash("sha256")
					.update(readFileSync(join(home, "files/photo")))
					.digest("hex")
			);
		} finally {
			db.close();
		}
	};
	const schedule = scheduledBackups(
		{
			app: "shop",
			keyRef: "owner://ARCHIVE_V1",
			intervalMs: 10,
			startsAt: 10,
			rpoMs: 20,
			rtoMs: 5,
			retain: 1,
			vault,
			scratch,
		},
		{
			lease: withSqliteLease,
			now: () => tick,
			resolve: async () => (valid ? key : undefined),
			verify: async (path) => {
				tick += delay;
				return readable && appRead(path);
			},
		},
	);
	const first = schedule.tick(capture);
	await expect(schedule.tick(capture)).rejects.toThrow("lease unavailable");
	expect(await first).toMatchObject({
		status: "verified",
		warning: null,
		proof: { elapsedMs: 1, rtoMet: true, rpoMet: true },
	});
	expect(await schedule.tick(capture)).toEqual({ status: "waiting", due: 20 });
	tick = 20;
	valid = false;
	await expect(schedule.tick(capture)).rejects.toThrow("Reauthorize");
	expect(schedule.inventory().map((s) => s.point)).toEqual([10]);
	valid = true;
	tick = 40;
	delay = 8;
	expect(await schedule.drill(10)).toMatchObject({
		ageMs: 30,
		elapsedMs: 8,
		rpoMet: false,
		rtoMet: false,
	});
	expect(await schedule.tick(capture)).toMatchObject({
		status: "verified",
		warning: expect.stringContaining("missed"),
	});
	expect(schedule.inventory().map((s) => s.point)).toEqual([48]);
	const { target } = await schedule.restore(48);
	expect(appRead(target)).toBe(true);
	readable = false;
	await expect(schedule.tick(capture)).rejects.toThrow(
		"Application read failed",
	);
	expect(schedule.inventory().map((s) => s.point)).toEqual([48]);
	const sealed = readdirSync(vault).find((name) => name.endsWith(".hbk"));
	if (!sealed) throw new Error("Missing encrypted snapshot");
	const file = join(vault, sealed);
	const encrypted = readFileSync(file);
	expect(encrypted.includes(photo)).toBe(false);
	encrypted[encrypted.length - 1] ^= 1;
	writeFileSync(file, encrypted);
	await expect(schedule.restore(48)).rejects.toThrow("integrity");
	expect(readFileSync(dbfile)).toEqual(bytes);
	expect(readdirSync(scratch)).toHaveLength(1);
});
