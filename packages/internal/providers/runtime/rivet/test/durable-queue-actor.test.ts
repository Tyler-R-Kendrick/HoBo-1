import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { DURABLE_QUEUE_MAX_LIMITS } from "@hobo/core";
import type { DurableQueueWitHost } from "@hobo/runtime-core/durable-queue-host";
import type { RawAccess } from "rivetkit/db";
import { expect, test } from "vitest";
import {
	createRivetDurableQueueActor,
	isRivetDurableQueueBinding,
	type RivetDurableQueueContext,
} from "../src/durable-queue-actor.js";

const limits = {
	...DURABLE_QUEUE_MAX_LIMITS,
	payloadBytes: 64,
	retainedMessages: 4,
	retainedReceipts: 20,
	operationWindowMs: 10_000,
};
const input = (nonce: string) => ({
	operation: { id: `v1.10000.${nonce}`, expiresAtMs: 10_000n },
	message: {
		idempotencyKey: nonce,
		body: new Uint8Array([0, 255]),
		attributes: [],
	},
});
const options = () => ({
	actorName: "queue",
	semanticDigest: `sha256:${"a".repeat(64)}`,
	allow: ["enqueue", "dequeue"] as const,
	queueKey: "jobs",
	limits,
	now: () => 1000,
	maxInFlight: 1,
	timeoutMs: 500,
	authorize: () => true,
});
const makeDb = () => {
	const sqlite = new DatabaseSync(":memory:");
	return {
		sqlite,
		async execute(query: string, ...args: unknown[]) {
			return sqlite.prepare(query).all(...(args as SQLInputValue[]));
		},
	};
};
const actions = (binding: ReturnType<typeof createRivetDurableQueueActor>) =>
	binding.actor.config.actions as {
		enqueue(
			context: RivetDurableQueueContext,
			input: Parameters<DurableQueueWitHost["enqueue"]>[0],
		): Promise<{ tag: string }>;
		dequeue(
			context: RivetDurableQueueContext,
			input: Parameters<DurableQueueWitHost["dequeue"]>[0],
		): Promise<{ tag: string }>;
		complete(
			context: RivetDurableQueueContext,
			input: Parameters<DurableQueueWitHost["complete"]>[0],
		): Promise<{ tag: string }>;
	};

test("a timed-out SQLite operation retains the shared actor capacity until it settles", async () => {
	let release!: () => void;
	let started!: () => void;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const entered = new Promise<void>((resolve) => {
		started = resolve;
	});
	const first = makeDb();
	const second = makeDb();
	const statements: string[] = [];
	const blocked = {
		async execute(query: string, ...args: unknown[]) {
			statements.push(query);
			started();
			await gate;
			return first.execute(query, ...args);
		},
	};
	const binding = createRivetDurableQueueActor({
		...options(),
		timeoutMs: 100,
	});
	const run = actions(binding);
	const request = run.enqueue(
		{ name: "queue", key: ["one"], db: blocked as RawAccess },
		input("abcdefghijklmn01"),
	);
	await entered;
	expect((await request).tag).toBe("unknown");
	expect(
		(
			await run.enqueue(
				{ name: "queue", key: ["two"], db: second as RawAccess },
				input("abcdefghijklmn02"),
			)
		).tag,
	).toBe("unknown");
	release();
	const deadline = performance.now() + 5_000;
	let outcome = "unknown";
	while (outcome === "unknown" && performance.now() < deadline) {
		outcome = (
			await run.enqueue(
				{ name: "queue", key: ["two"], db: second as RawAccess },
				input("abcdefghijklmn02"),
			)
		).tag;
		if (outcome === "unknown")
			await new Promise((resolve) => setTimeout(resolve, 10));
	}
	expect(statements).toHaveLength(1);
	expect(outcome).toBe("committed");
	first.sqlite.close();
	second.sqlite.close();
}, 15_000);

test("a lost SQLite write is unknown and replay recovers the same receipt", async () => {
	const database = makeDb();
	let lose = true;
	const db = {
		async execute(query: string, ...args: unknown[]) {
			const result = await database.execute(query, ...args);
			if (lose && query.startsWith("INSERT")) {
				lose = false;
				throw new Error("lost response");
			}
			return result;
		},
	};
	const binding = createRivetDurableQueueActor(options());
	const request = input("abcdefghijklmn01");
	const context = { name: "queue", key: ["one"], db: db as RawAccess };
	expect((await actions(binding).enqueue(context, request)).tag).toBe(
		"unknown",
	);
	expect(await actions(binding).enqueue(context, request)).toMatchObject({
		tag: "committed",
		val: { messageId: "m1", idempotencyKey: "abcdefghijklmn01" },
	});
	database.sqlite.close();
});

test("a revoked scope does not disclose a committed outcome", async () => {
	const database = makeDb();
	const binding = createRivetDurableQueueActor({
		...options(),
		authorize: ({ phase }) => phase !== "disclose",
	});
	const outcome = await actions(binding).enqueue(
		{ name: "queue", key: ["one"], db: database as RawAccess },
		input("abcdefghijklmn01"),
	);
	expect(outcome.tag).toBe("unknown");
	database.sqlite.close();
});

test("a slow database authority cannot start SQL after the deadline", async () => {
	const database = makeDb();
	let calls = 0;
	const db = {
		async execute(query: string, ...args: unknown[]) {
			calls++;
			return database.execute(query, ...args);
		},
	};
	const binding = createRivetDurableQueueActor({
		...options(),
		timeoutMs: 10,
		authorize: ({ phase }) => {
			if (phase === "database") {
				const deadline = performance.now() + 20;
				while (performance.now() < deadline) {}
			}
			return true;
		},
	});
	const result = await actions(binding).enqueue(
		{ name: "queue", key: ["one"], db: db as RawAccess },
		input("abcdefghijklmn01"),
	);
	expect(result.tag).toBe("unknown");
	expect(calls).toBe(0);
	database.sqlite.close();
});

test("an asynchronous authority keeps capacity until its unexpected work settles", async () => {
	const database = makeDb();
	let finish!: () => void;
	const gate = new Promise<void>((resolve) => {
		finish = resolve;
	});
	let first = true;
	const binding = createRivetDurableQueueActor({
		...options(),
		authorize: () => {
			if (first) {
				first = false;
				return gate as never;
			}
			return true;
		},
	});
	const run = actions(binding);
	const context = { name: "queue", key: ["one"], db: database as RawAccess };
	expect((await run.enqueue(context, input("abcdefghijklmn01"))).tag).toBe(
		"unknown",
	);
	expect((await run.enqueue(context, input("abcdefghijklmn02"))).tag).toBe(
		"unknown",
	);
	finish();
	await gate;
	expect((await run.enqueue(context, input("abcdefghijklmn02"))).tag).toBe(
		"committed",
	);
	database.sqlite.close();
});

test("an unobservable authority result quarantines its capacity", async () => {
	const database = makeDb();
	let first = true;
	const binding = createRivetDurableQueueActor({
		...options(),
		authorize: () => {
			if (first) {
				first = false;
				return Object.create(null) as never;
			}
			return true;
		},
	});
	const run = actions(binding);
	const context = { name: "queue", key: ["one"], db: database as RawAccess };
	expect((await run.enqueue(context, input("abcdefghijklmn01"))).tag).toBe(
		"unknown",
	);
	expect((await run.enqueue(context, input("abcdefghijklmn02"))).tag).toBe(
		"unknown",
	);
	database.sqlite.close();
});

test("binding identity covers the queue configuration and cannot be forged", () => {
	const first = createRivetDurableQueueActor(options());
	const second = createRivetDurableQueueActor({
		...options(),
		queueKey: "other",
	});
	expect(isRivetDurableQueueBinding(first)).toBe(true);
	expect(isRivetDurableQueueBinding({ ...first })).toBe(false);
	expect(first.semanticDigest).not.toBe(second.semanticDigest);
	const restricted = createRivetDurableQueueActor({
		...options(),
		allow: ["enqueue"],
	});
	const reordered = createRivetDurableQueueActor({
		...options(),
		allow: ["dequeue", "enqueue"],
	});
	expect(first.semanticDigest).not.toBe(restricted.semanticDigest);
	expect(first.semanticDigest).toBe(reordered.semanticDigest);
	expect(() =>
		createRivetDurableQueueActor({
			...options(),
			allow: ["enqueue", "enqueue"],
		}),
	).toThrow("rivet_queue.invalid_allow");
	expect(Object.isFrozen(first.actor.config.actions)).toBe(true);
});

test("enqueue-only actors do not dispatch dequeue or settlement", async () => {
	const database = makeDb();
	let statements = 0;
	const db = {
		async execute(query: string, ...args: unknown[]) {
			statements++;
			return database.execute(query, ...args);
		},
	};
	const binding = createRivetDurableQueueActor({
		...options(),
		allow: ["enqueue"],
	});
	const run = actions(binding);
	const context = { name: "queue", key: ["one"], db: db as RawAccess };
	expect((await run.enqueue(context, input("abcdefghijklmn01"))).tag).toBe(
		"committed",
	);
	const afterEnqueue = statements;
	const operation = { id: "v1.10000.abcdefghijklmn02", expiresAtMs: 10_000n };
	expect(
		(
			await run.dequeue(context, {
				operation,
				maxMessages: 1,
				visibilityTimeoutMs: 10n,
			})
		).tag,
	).toBe("unknown");
	expect(
		(await run.complete(context, { operation, messageId: "m1", leaseId: "l1" }))
			.tag,
	).toBe("unknown");
	expect(statements).toBe(afterEnqueue);
	database.sqlite.close();
});
