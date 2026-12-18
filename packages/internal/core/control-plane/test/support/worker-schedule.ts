import {
	createEnqueueResult,
	createLeasedMessage,
	createScheduledTimer,
	type LeasedMessage,
	type Queue,
} from "@hobo/core";
import { openSqlite } from "@hobo/core/sqlite";
import { planCompose } from "../../src/release/compose.js";
import { openWorkerSchedule } from "../../src/release/jobs.js";
import { composeAuthority, composeSource } from "./compose-app.js";

export function workerScheduleFixture(
	start: string,
	daily = "01:30",
	path = ":memory:",
) {
	const db = openSqlite(path);
	db.exec("CREATE TABLE output(line TEXT)");
	const review = planCompose(JSON.stringify(composeSource()), composeAuthority);
	const spec = {
		worker: "worker",
		name: "sync",
		identity: "runner",
		timeZone: "America/New_York",
		daily,
	};
	let timestamp = Date.parse(start);
	const scheduled = new Set<string>();
	const messages = new Map<string, LeasedMessage>();
	const leased = new Map<string, number>();
	let interrupt = false;
	const clock = {
		nowMs: () => timestamp,
		sleep(run_id: string, delay: number, options: { idempotencyKey: string }) {
			const id = options.idempotencyKey;
			const deduped = scheduled.has(id);
			scheduled.add(id);
			return createScheduledTimer({
				timer_id: id,
				run_id,
				fire_at: new Date(timestamp + delay).toISOString(),
				idempotency_key: id,
				deduped,
			});
		},
	};
	const queue: Pick<Queue, "enqueue" | "dequeue" | "complete" | "release"> = {
		async enqueue(key, body, options) {
			const id = options.idempotencyKey;
			const deduped = messages.has(id);
			if (!deduped)
				messages.set(
					id,
					createLeasedMessage({
						message_id: id,
						queue_name: key,
						idempotency_key: id,
						body,
						lease_id: id,
						lease_expires_at: new Date(timestamp + 60000).toISOString(),
						delivery_attempt: 1,
					}),
				);
			return createEnqueueResult({
				message_id: id,
				idempotency_key: id,
				deduped,
			});
		},
		dequeue(_, options) {
			const result = [...messages.values()]
				.filter((message) => (leased.get(message.messageId) ?? 0) <= timestamp)
				.slice(0, options?.maxMessages ?? 1);
			for (const message of result)
				leased.set(
					message.messageId,
					timestamp + (options?.visibilityTimeoutMs ?? 30000),
				);
			if (interrupt && result.length > 0) {
				interrupt = false;
				throw new Error("crash after dequeue");
			}
			return result;
		},
		complete(messageId) {
			leased.delete(messageId);
			return { messageId, deduped: !messages.delete(messageId) };
		},
		release(messageId) {
			leased.delete(messageId);
			return { messageId };
		},
	};
	const reopen = (worker = "worker", connection = db) =>
		openWorkerSchedule(
			connection,
			review,
			{ ...spec, worker },
			{ clock, queue, authorize: () => true },
		);
	const task = reopen();
	function save() {
		db.prepare("INSERT INTO output VALUES(?)").run("saved");
		return true as const;
	}
	return {
		db,
		task,
		reopen,
		scheduled,
		interrupt: () => {
			interrupt = true;
		},
		save,
		messages,
		advance: (n: number) => {
			timestamp += 60000 * n;
		},
		count: () => db.prepare("SELECT * FROM output").all().length,
	};
}
