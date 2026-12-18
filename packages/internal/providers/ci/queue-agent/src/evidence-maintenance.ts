import { lstatSync } from "node:fs";
import { isAbsolute } from "node:path";
import { openSqlite } from "@hobo/core/sqlite";
import { z } from "zod";
import { repositoryPath } from "./evidence.js";
import type { RelayConnection } from "./relay.js";

type Request = Readonly<{
	path: string;
	connection: RelayConnection;
	action: "export" | "expire" | "erase";
	nowMs: number;
}>;

type Check = (request: Request) => {
	authorized: boolean;
	offline: boolean;
	revoked: boolean;
	held: boolean;
};

const time = z.int().nonnegative();
const hash = z.string().regex(/^[0-9a-f]{64}$/);
const rows = {
	deliveries: z.object({
		digest: hash,
		number: time,
		received: time,
		done: z.union([z.literal(0), z.literal(1)]),
	}),
	active: z.object({ number: z.int().positive(), checked: time }),
	cursors: z.object({
		role: z.enum(["review", "stewardship", "issues", "analytics"]),
		page: z.int().positive(),
		due: time,
	}),
	reviews: z.object({
		number: z.int().positive(),
		digest: hash,
		completed: time,
	}),
	threads: z.object({ number: z.int().positive(), completed: time }),
};

function permit(request: Request, check: Check) {
	const status = check(request);
	if (
		status?.authorized !== true ||
		status.offline !== true ||
		status.revoked !== true ||
		status.held !== false
	)
		throw new Error("Evidence maintenance denied");
}

function exportRecords(
	db: ReturnType<typeof openSqlite>,
	target: string,
	threads: boolean,
) {
	const prefix = `${target}:`;
	const reviews = `${prefix}review:`;
	const select = <T>(schema: z.ZodType<T>, sql: string, key: string) => {
		const result = db.prepare(sql).all(key);
		if (result.length > 10000) throw new Error("Evidence export exceeds limit");
		const parsed = z.array(schema).safeParse(result);
		if (!parsed.success) throw new Error("Invalid evidence export");
		return parsed.data;
	};
	const records = {
		deliveries: select(
			rows.deliveries,
			"SELECT digest,number,received,done FROM evidence_delivery WHERE target=? ORDER BY digest LIMIT 10001",
			target,
		),
		active: select(
			rows.active,
			"SELECT number,checked FROM evidence_active WHERE target=? ORDER BY number LIMIT 10001",
			target,
		),
		cursors: select(
			rows.cursors,
			"SELECT substr(target,length(?1)+1) AS role,page,due FROM evidence_cursor WHERE instr(target,?1)=1 ORDER BY target LIMIT 10001",
			prefix,
		),
		reviews: select(
			rows.reviews,
			"SELECT CAST(substr(target,length(?1)+1) AS INTEGER) AS number,digest,completed FROM evidence_review WHERE instr(target,?1)=1 ORDER BY target LIMIT 10001",
			reviews,
		),
		threads: threads
			? select(
					rows.threads,
					"SELECT CAST(substr(target,length(?1)+1) AS INTEGER) AS number,completed FROM evidence_threads WHERE instr(target,?1)=1 ORDER BY target LIMIT 10001",
					reviews,
				)
			: [],
	};
	return {
		records,
		counts: {
			deliveries: records.deliveries.length,
			active: records.active.length,
			cursors: records.cursors.length,
			reviews: records.reviews.length,
			threads: records.threads.length,
		},
	};
}
function removeRecords(
	db: ReturnType<typeof openSqlite>,
	target: string,
	threads: boolean,
	{ action, nowMs }: Request,
) {
	const prefix = `${target}:`;
	const reviews = `${prefix}review:`;
	const expire = action === "expire";
	const remove = (sql: string, ...params: (number | string)[]) =>
		Number(db.prepare(sql).run(...params).changes);
	const cutoff = nowMs - 30 * 86400000;
	const counts = {
		deliveries: expire
			? remove(
					"DELETE FROM evidence_delivery WHERE target=? AND done=1 AND received<?",
					target,
					nowMs - 7 * 86400000,
				)
			: remove("DELETE FROM evidence_delivery WHERE target=?", target),
		active: expire
			? 0
			: remove("DELETE FROM evidence_active WHERE target=?", target),
		cursors: expire
			? 0
			: remove("DELETE FROM evidence_cursor WHERE instr(target,?)=1", prefix),
		reviews: remove(
			"DELETE FROM evidence_review WHERE instr(target,?)=1 AND (?=0 OR completed<=?)",
			reviews,
			Number(expire),
			cutoff,
		),
		threads: threads
			? remove(
					"DELETE FROM evidence_threads WHERE instr(target,?)=1 AND (?=0 OR completed<=?)",
					reviews,
					Number(expire),
					cutoff,
				)
			: 0,
	};
	return { counts, records: undefined };
}

export function maintainEvidenceJournal(options: Request & { check: Check }) {
	const { path, action, nowMs, check } = options;
	const { installationId, repository } = options.connection;
	const connection = Object.freeze({ installationId, repository });
	const request = Object.freeze({ path, action, nowMs, connection });
	if (
		!["export", "expire", "erase"].includes(action) ||
		!Number.isSafeInteger(nowMs) ||
		nowMs <= 0 ||
		!isAbsolute(path) ||
		!z.string().safeParse(repository).success
	)
		throw new Error("Invalid evidence maintenance request");
	const target = `${installationId}:${repositoryPath(connection)}`;

	permit(request, check);
	if (!lstatSync(path).isFile()) throw new Error("Invalid evidence journal");
	const reading = action === "export";
	const db = openSqlite(path, { readOnly: reading });
	try {
		db.exec(reading ? "BEGIN" : "BEGIN IMMEDIATE");
		try {
			const threads = !!db
				.prepare(
					"SELECT 1 FROM sqlite_schema WHERE type='table' AND name='evidence_threads'",
				)
				.get();
			const report = reading
				? exportRecords(db, target, threads)
				: removeRecords(db, target, threads, request);
			permit(request, check);
			db.exec("COMMIT");
			return report;
		} catch (error) {
			db.exec("ROLLBACK");
			throw error;
		}
	} finally {
		db.close();
	}
}
