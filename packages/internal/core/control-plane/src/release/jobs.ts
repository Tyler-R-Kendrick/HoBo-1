import { randomUUID } from "node:crypto";
import {
	type LeasedMessage,
	parseIdempotencyKey,
	parseQueueName,
	parseRunId,
	type Queue,
	QueueLeaseLostError,
	type VirtualClock,
} from "@hobo/core";
import { constantTimeEqual } from "@hobo/core/constant-time";
import { isJsonNumber, isJsonObject, isJsonString } from "@hobo/core/json";
import type { SqliteConnection } from "@hobo/core/sqlite";
import { hashDeploymentPlan } from "@hobo/manifest-plan";
import { checkReleaseName } from "../_generated/cue/release/parse.js";
import type { ComposePlan } from "./compose.js";

function refuse(): never {
	throw new Error(
		"Worker schedule unavailable. Check identity, time zone, revision and private placement.",
	);
}
const minute = 60000;
const timeout = 30000;
const retries = 2;
const visibility = timeout * 2;
const running = new WeakMap<SqliteConnection, Map<string, AbortController>>();
function calendar(zone: string, daily: string) {
	const time = new Date(`2024-01-01T${daily}:00.000Z`);
	if (
		!Number.isFinite(time.getTime()) ||
		time.toISOString() !== `2024-01-01T${daily}:00.000Z`
	)
		refuse();
	const format = new Intl.DateTimeFormat("sv-SE", {
		timeZone: zone,
		year: "numeric",
		month: "2-digit",
		day: "2-digit",
		hour: "2-digit",
		minute: "2-digit",
		hourCycle: "h23",
	});
	return (from: number, direction: 1 | -1, skip: string) => {
		let instant =
			Math.floor(from / minute) * minute + (direction === 1 ? minute : 0);
		for (let i = 0; i < 4320; i++, instant += direction * minute) {
			const local = format.format(instant);
			const day = local.slice(0, 10);
			if (local.slice(-5) === daily && day !== skip) return { instant, day };
		}
		return refuse();
	};
}

export function openWorkerSchedule(
	db: SqliteConnection,
	review: ComposePlan,
	spec: {
		readonly worker: string;
		readonly name: string;
		readonly timeZone: string;
		readonly daily: string;
		readonly identity: string;
	},
	host: {
		readonly clock: Pick<VirtualClock, "nowMs" | "sleep">;
		readonly queue: Pick<Queue, "enqueue" | "dequeue" | "complete" | "release">;
		authorize(
			deployment: string,
			planHash: string,
			worker: string,
			identity: string,
		): boolean;
	},
) {
	const { deploymentId, planHash } = review;
	if (
		hashDeploymentPlan(review.plan) !== planHash ||
		review.plan.resources.some((r) => r.deploymentId !== deploymentId)
	)
		refuse();
	const { worker, name, timeZone, daily, identity } = spec;
	const details = review.plan.resources.find((r) => r.name === worker)
		?.realizationParameters?.release;
	if (
		!isJsonObject(details) ||
		details.role !== "worker" ||
		details.route !== undefined ||
		!checkReleaseName(name).ok ||
		!checkReleaseName(identity).ok
	)
		refuse();
	const key = parseQueueName([deploymentId, worker, name].join(":"));
	const runId = parseRunId(key);
	const version = JSON.stringify([planHash, timeZone, daily, identity]);
	const { clock, queue } = host;
	const requireOwner = () => {
		if (host.authorize(deploymentId, planHash, worker, identity) !== true)
			refuse();
	};
	requireOwner();
	const find = calendar(timeZone, daily);
	db.exec(`CREATE TABLE IF NOT EXISTS worker_schedule(
 id TEXT PRIMARY KEY, version TEXT NOT NULL, next_at INTEGER NOT NULL, day TEXT NOT NULL DEFAULT '',
 state TEXT NOT NULL DEFAULT 'waiting', attempt INTEGER NOT NULL DEFAULT 0, available INTEGER NOT NULL DEFAULT 0,
 nonce TEXT NOT NULL DEFAULT '', reason TEXT NOT NULL DEFAULT '',last_day TEXT NOT NULL DEFAULT '',last_state TEXT NOT NULL DEFAULT '');
 CREATE TABLE IF NOT EXISTS worker_commit(
 id TEXT NOT NULL,day TEXT NOT NULL,executor TEXT NOT NULL,completed INTEGER NOT NULL, PRIMARY KEY(id,day));`);
	const initial = find(clock.nowMs(), 1, "");
	db.prepare(
		"INSERT OR IGNORE INTO worker_schedule(id,version,next_at) VALUES(?,?,?)",
	).run(key, version, initial.instant);
	function read() {
		const row = db
			.prepare("SELECT * FROM worker_schedule WHERE id=? AND version=?")
			.get(key, version);
		if (
			!row ||
			!isJsonNumber(row.next_at) ||
			!isJsonString(row.day) ||
			!isJsonString(row.state) ||
			!isJsonNumber(row.attempt) ||
			!isJsonNumber(row.available) ||
			!isJsonString(row.nonce) ||
			!isJsonString(row.reason) ||
			!isJsonString(row.last_day) ||
			!isJsonString(row.last_state)
		)
			return refuse();
		return {
			state: row.state,
			next: row.next_at,
			attempt: row.attempt,
			day: row.day,
			available: row.available,
			nonce: row.nonce,
			reason: row.reason,
			last: row.last_day ? { day: row.last_day, state: row.last_state } : null,
		};
	}
	function view() {
		requireOwner();
		const row = read();
		const pending = ["queued", "running", "retry"].includes(row.state);
		const next =
			row.state === "stopped" ? null : pending ? row.available : row.next;
		return {
			worker,
			identity,
			timeZone,
			daily,
			concurrency: "forbid",
			missed: "latest",
			timeoutMs: timeout,
			retries,
			day: row.day,
			attempt: row.attempt,
			state: row.state,
			pending,
			next,
			failure: row.reason,
			last: row.last,
			action:
				row.state === "stopped"
					? "none"
					: row.state === "running"
						? "check timeout"
						: row.state === "failed"
							? "review worker"
							: pending
								? "deliver"
								: "wait",
		};
	}
	function arm() {
		const { next } = view();
		if (next !== null)
			clock.sleep(runId, Math.max(0, next - clock.nowMs()), {
				idempotencyKey: `${key}:${next}`,
			});
	}
	arm();
	const executions = running.get(db) ?? new Map<string, AbortController>();
	running.set(db, executions);
	function scheduleLeaseRecovery() {
		const when = clock.nowMs() + visibility;
		clock.sleep(runId, visibility, { idempotencyKey: `${key}:sweep:${when}` });
	}
	function cancel(day: string) {
		requireOwner();
		const result = db
			.prepare(
				"UPDATE worker_schedule SET state='cancelled',last_day=day,last_state='cancelled',nonce='',reason='' WHERE id=? AND version=? AND day=? AND state IN ('queued','running','retry')",
			)
			.run(key, version, day);
		if (result.changes) {
			executions.get(key)?.abort();
			scheduleLeaseRecovery();
			drain();
			arm();
		}
		return view();
	}
	function stop() {
		requireOwner();
		db.prepare(
			"UPDATE worker_schedule SET state='stopped',nonce='',reason='' WHERE id=? AND version=?",
		).run(key, version);
		executions.get(key)?.abort();
		scheduleLeaseRecovery();
		drain();
		return view();
	}
	function complete(message: LeasedMessage) {
		try {
			queue.complete(message.messageId, message.leaseId);
		} catch (error) {
			if (!(error instanceof QueueLeaseLostError)) throw error;
		}
	}
	function drain() {
		const messages = queue.dequeue(key, {
			maxMessages: 16,
			visibilityTimeoutMs: visibility,
		});
		for (const message of messages) {
			const current = read();
			if (
				message.idempotencyKey === `${key}:${current.day}:${current.attempt}` &&
				["queued", "retry"].includes(current.state)
			)
				queue.release(message.messageId, message.leaseId);
			else complete(message);
		}
		if (messages.length === 16) scheduleLeaseRecovery();
	}
	function fail(nonce: string, reason: string) {
		db.prepare(
			"UPDATE worker_schedule SET state=CASE WHEN attempt>? THEN 'failed' ELSE 'retry' END,last_day=CASE WHEN attempt>? THEN day ELSE last_day END,last_state=CASE WHEN attempt>? THEN 'failed' ELSE last_state END,available=?,reason=?,nonce='' WHERE id=? AND version=? AND state='running' AND nonce=?",
		).run(
			retries,
			retries,
			retries,
			clock.nowMs() + minute,
			reason,
			key,
			version,
			nonce,
		);
	}
	function finish(
		nonce: string,
		commit: (connection: SqliteConnection) => true,
	) {
		db.exec("BEGIN IMMEDIATE");
		try {
			requireOwner();
			const row = read();
			if (
				row.state !== "running" ||
				!constantTimeEqual(row.nonce, nonce) ||
				clock.nowMs() >= row.available
			)
				refuse();
			db.prepare("INSERT INTO worker_commit VALUES(?,?,?,?)").run(
				key,
				row.day,
				identity,
				clock.nowMs(),
			);
			if (commit(db) !== true || clock.nowMs() >= row.available) refuse();
			requireOwner();
			const saved = db
				.prepare(
					"UPDATE worker_schedule SET state='completed',last_day=day,last_state='completed',nonce='',reason='' WHERE id=? AND version=? AND state='running' AND nonce=?",
				)
				.run(key, version, nonce);
			if (!saved.changes) refuse();
			db.exec("COMMIT");
		} catch {
			db.exec("ROLLBACK");
			refuse();
		}
	}
	function prepare() {
		let row = read();
		const now = clock.nowMs();
		if (row.state === "running" && now >= row.available) {
			fail(row.nonce, "timed out");
			executions.get(key)?.abort();
			row = read();
		}
		if (
			!["running", "retry", "queued", "stopped"].includes(row.state) &&
			row.next <= now
		) {
			const due = find(now, -1, "");
			const next = find(now, 1, due.day);
			db.prepare(
				"UPDATE worker_schedule SET state='queued',day=?,next_at=?,attempt=0,available=?,reason='' WHERE id=? AND version=? AND state=? AND next_at=? AND day<>?",
			).run(
				due.day,
				next.instant,
				now,
				key,
				version,
				row.state,
				row.next,
				due.day,
			);
			row = read();
		}
		return row;
	}
	async function tick(
		run: (
			key: string,
			signal: AbortSignal,
		) => Promise<(connection: SqliteConnection) => true>,
	) {
		requireOwner();
		const row = prepare();
		if (["stopped", "cancelled", "failed", "completed"].includes(row.state))
			drain();
		if (
			!["queued", "retry"].includes(row.state) ||
			clock.nowMs() < row.available
		) {
			arm();
			return view();
		}
		const occurrence = `${key}:${row.day}`;
		const idempotencyKey = parseIdempotencyKey(`${occurrence}:${row.attempt}`);
		scheduleLeaseRecovery();
		await queue.enqueue(key, { occurrence }, { idempotencyKey });
		if (read().state === "stopped") {
			drain();
			return view();
		}
		for (const message of queue.dequeue(key, {
			maxMessages: 8,
			visibilityTimeoutMs: visibility,
		})) {
			if (message.idempotencyKey !== idempotencyKey) {
				const current = read();
				if (
					message.idempotencyKey ===
						`${key}:${current.day}:${current.attempt}` &&
					["queued", "retry"].includes(current.state)
				)
					queue.release(message.messageId, message.leaseId);
				else complete(message);
				continue;
			}
			const nonce = randomUUID();
			requireOwner();
			const claimed = db
				.prepare(
					"UPDATE worker_schedule SET state='running',attempt=attempt+1,nonce=?,available=? WHERE id=? AND version=? AND state=? AND day=? AND attempt=?",
				)
				.run(
					nonce,
					clock.nowMs() + timeout,
					key,
					version,
					row.state,
					row.day,
					row.attempt,
				);
			if (claimed.changes) {
				const controller = new AbortController();
				executions.set(key, controller);
				const watchdog = setInterval(() => {
					try {
						const current = read();
						if (
							current.state !== "running" ||
							!constantTimeEqual(current.nonce, nonce) ||
							clock.nowMs() >= current.available
						)
							controller.abort();
						else requireOwner();
					} catch {
						controller.abort();
					}
				}, 200);
				const timer = setTimeout(() => controller.abort(), timeout);
				try {
					arm();
					const aborted = new Promise<never>((_, reject) =>
						controller.signal.addEventListener(
							"abort",
							() => reject(new Error("cancelled")),
							{ once: true },
						),
					);
					const write = await Promise.race([
						run(occurrence, controller.signal),
						aborted,
					]);
					finish(nonce, write);
				} catch {
					fail(
						nonce,
						controller.signal.aborted || clock.nowMs() >= read().available
							? "timed out"
							: "worker failed",
					);
				} finally {
					clearTimeout(timer);
					clearInterval(watchdog);
					if (executions.get(key) === controller) executions.delete(key);
				}
			}
			complete(message);
		}
		db.prepare(
			"UPDATE worker_schedule SET available=? WHERE id=? AND version=? AND day=? AND state=? AND attempt=? AND available=?",
		).run(
			clock.nowMs() + visibility,
			key,
			version,
			row.day,
			row.state,
			row.attempt,
			row.available,
		);
		arm();
		return view();
	}
	return Object.freeze({ tick, view, stop, cancel });
}
