import type { SqliteConnection } from "@hobo/core/sqlite";
import { z } from "zod";
import type { ApplicationStackRecovery } from "./stack-contract.js";

const claim = z.object({
	digest: z.hash("sha256"),
	original: z.hash("sha256"),
	sent: z.union([z.literal(0), z.literal(1), z.literal(0n), z.literal(1n)]),
	published: z.hash("sha256").nullable(),
	grant_id: z.string().nullable(),
	proof: z.string().nullable(),
});
const duration = z.int().nonnegative();
const recovery = z.strictObject({
	point: duration,
	ageMs: duration,
	elapsedMs: duration,
	rpoMet: z.literal(true),
	rtoMet: z.literal(true),
});
export function requireStack(condition: boolean): asserts condition {
	if (!condition) throw new Error("Application stack check failed.");
}

export function stackState(db: SqliteConnection, attempt: string) {
	function read() {
		if (
			!db
				.prepare(
					"SELECT 1 FROM sqlite_master WHERE type='table' AND name='application_stacks'",
				)
				.get()
		)
			return null;
		const row = db
			.prepare(
				"SELECT digest,original,sent,published,grant_id,proof FROM application_stacks WHERE attempt=?",
			)
			.get(attempt);
		if (!row) return null;
		const parsed = claim.parse(row);
		return {
			...parsed,
			proof: parsed.proof ? recovery.parse(JSON.parse(parsed.proof)) : null,
		};
	}
	function admit(digest: string, original: string) {
		db.exec(`CREATE TABLE IF NOT EXISTS application_stacks(
 attempt TEXT PRIMARY KEY, digest TEXT NOT NULL, original TEXT NOT NULL, sent INTEGER NOT NULL DEFAULT 0,
 published TEXT, grant_id TEXT, proof TEXT)`);
		db.prepare(
			"INSERT OR IGNORE INTO application_stacks(attempt,digest,original) VALUES (?,?,?)",
		).run(attempt, digest, original);
		requireStack(read()?.digest === digest);
	}
	function reserveDns(digest: string, original: string) {
		requireStack(
			db
				.prepare(`UPDATE application_stacks SET sent=1 WHERE attempt=? AND digest=? AND original=?
 AND sent=0 AND published IS NULL`)
				.run(attempt, digest, original).changes > 0,
		);
	}
	function publish(
		digest: string,
		domainDigest: string,
		grant: string,
		proof: ApplicationStackRecovery,
	) {
		requireStack(
			db
				.prepare(`UPDATE application_stacks SET published=?,grant_id=?,proof=?
 WHERE attempt=? AND digest=? AND published IS NULL`)
				.run(
					domainDigest,
					grant,
					JSON.stringify(recovery.parse(proof)),
					attempt,
					digest,
				).changes > 0,
		);
	}
	return { read, admit, reserveDns, publish };
}
