/* oxlint-disable anti-slop/no-unsafe-dictionary-type */
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { DURABLE_QUEUE_MAX_LIMITS } from "@hobo/core";
import { test, vi } from "vitest";
import { createAtomicDurableQueue } from "../src/atomic-durable-queue.js";
import { createDurableQueueWitHost } from "../src/durable-queue-host.js";
import { createSqliteAtomicQueueStore } from "../src/sqlite-atomic-queue-store.js";

test.each(["throws", "fires", "fires then throws"] as const)(
	"does not dispatch SQLite operations when timer setup %s",
	async (mode) => {
		const timer = vi
			.spyOn(globalThis, "setTimeout")
			.mockImplementationOnce((callback) => {
				if (mode !== "throws") callback();
				if (mode !== "fires") throw new Error("timer unavailable");
				return 0 as never;
			});
		const execute = vi.fn(async () => []);
		try {
			const store = createSqliteAtomicQueueStore({
				database: { execute },
				queueKey: "queue",
			});
			assert.deepEqual(await store.compareAndSwap(0, new Uint8Array([1])), {
				status: "unknown",
			});
			assert.equal(execute.mock.calls.length, 0);
			assert.deepEqual(await store.load(), { status: "missing" });
		} finally {
			timer.mockRestore();
		}
	},
);

test("preserves completed SQLite results when timer cancellation fails", async () => {
	const timer = vi
		.spyOn(globalThis, "setTimeout")
		.mockImplementation(() => 0 as never);
	const cancel = vi.spyOn(globalThis, "clearTimeout").mockImplementation(() => {
		throw new Error("timer unavailable");
	});
	try {
		const store = createSqliteAtomicQueueStore({
			database: { execute: async () => [] },
			queueKey: "queue",
		});
		assert.deepEqual(await store.load(), { status: "missing" });
	} finally {
		cancel.mockRestore();
		timer.mockRestore();
	}
});

test("SQLite compare-and-swap isolates queues and rejects stale writers", async () => {
	const sqlite = new DatabaseSync(":memory:");
	const database = {
		async execute(query: string, ...args: unknown[]) {
			return sqlite.prepare(query).all(...(args as SQLInputValue[]));
		},
	};
	try {
		const first = createSqliteAtomicQueueStore({ database, queueKey: "one" });
		const second = createSqliteAtomicQueueStore({ database, queueKey: "two" });
		assert.deepEqual(await first.load(), { status: "missing" });
		assert.deepEqual(await first.compareAndSwap(0, new Uint8Array([1, 2])), {
			status: "committed",
		});
		assert.deepEqual(await first.compareAndSwap(0, new Uint8Array([3])), {
			status: "unknown",
		});
		assert.deepEqual(await second.load(), { status: "missing" });
		assert.deepEqual(await first.compareAndSwap(1, new Uint8Array([4])), {
			status: "committed",
		});
		assert.deepEqual(await first.load(), {
			status: "available",
			revision: 2,
			bytes: new Uint8Array([4]),
		});
	} finally {
		sqlite.close();
	}
});

test("a lost SQLite response is unknown and the committed revision can be recovered", async () => {
	const sqlite = new DatabaseSync(":memory:");
	let loseResponse = true;
	const database = {
		async execute(query: string, ...args: unknown[]) {
			const rows = sqlite.prepare(query).all(...(args as SQLInputValue[]));
			if (loseResponse && query.startsWith("INSERT")) {
				loseResponse = false;
				throw new Error("response lost");
			}
			return rows;
		},
	};
	try {
		const store = createSqliteAtomicQueueStore({ database, queueKey: "queue" });
		assert.deepEqual(await store.compareAndSwap(0, new Uint8Array([7])), {
			status: "unknown",
		});
		assert.deepEqual(await store.load(), {
			status: "available",
			revision: 1,
			bytes: new Uint8Array([7]),
		});
		assert.deepEqual(await store.compareAndSwap(0, new Uint8Array([8])), {
			status: "unknown",
		});
	} finally {
		sqlite.close();
	}
});

test("a queued write snapshots its bytes before the database runs", async () => {
	const sqlite = new DatabaseSync(":memory:");
	let release: (() => void) | undefined;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	let blocked = true;
	const database = {
		async execute(query: string, ...args: unknown[]) {
			if (blocked) {
				blocked = false;
				await gate;
			}
			return sqlite.prepare(query).all(...(args as SQLInputValue[]));
		},
	};
	try {
		const store = createSqliteAtomicQueueStore({ database, queueKey: "queue" });
		const bytes = new Uint8Array([1, 2]);
		const pending = store.compareAndSwap(0, bytes);
		bytes[0] = 9;
		release?.();
		assert.deepEqual(await pending, { status: "committed" });
		assert.deepEqual(await store.load(), {
			status: "available",
			revision: 1,
			bytes: new Uint8Array([1, 2]),
		});
	} finally {
		sqlite.close();
	}
});

test("SQLite failures remain explicit and inputs are bounded", async () => {
	const sqlite = new DatabaseSync(":memory:");
	const database = {
		async execute(query: string, ...args: unknown[]) {
			return sqlite.prepare(query).all(...(args as SQLInputValue[]));
		},
	};
	const store = createSqliteAtomicQueueStore({ database, queueKey: "queue" });
	assert.throws(() => createSqliteAtomicQueueStore({ database, queueKey: "" }));
	await assert.rejects(store.compareAndSwap(-1, new Uint8Array([1])));
	await assert.rejects(store.compareAndSwap(0, new Uint8Array(256 * 1024 + 1)));
	sqlite.close();
	assert.deepEqual(await store.load(), { status: "unavailable" });
	assert.deepEqual(await store.compareAndSwap(0, new Uint8Array([1])), {
		status: "unknown",
	});
});

test("invalid database responses are reported as unavailable or unknown", async () => {
	const malformed = {
		get revision(): never {
			throw new Error("invalid row");
		},
	};
	const database = {
		async execute(query: string): Promise<readonly Record<string, unknown>[]> {
			return query.startsWith("CREATE") ? [] : [malformed];
		},
	};
	const store = createSqliteAtomicQueueStore({ database, queueKey: "queue" });
	assert.deepEqual(await store.load(), { status: "unavailable" });
	assert.deepEqual(await store.compareAndSwap(0, new Uint8Array([1])), {
		status: "unknown",
	});
});

test("SQLite byte-array results are copied and malformed arrays are unavailable", async () => {
	let state: (number | string)[] = [0, 255, 7];
	const database = {
		async execute(query: string): Promise<readonly Record<string, unknown>[]> {
			return query.startsWith("CREATE") ? [] : [{ revision: 1, state }];
		},
	};
	const store = createSqliteAtomicQueueStore({ database, queueKey: "queue" });
	const result = await store.load();
	assert.deepEqual(result, {
		status: "available",
		revision: 1,
		bytes: new Uint8Array([0, 255, 7]),
	});
	const sparse: number[] = [];
	sparse.length = 1;
	for (const invalid of [
		[-1],
		[256],
		[1.5],
		["1"],
		sparse,
		Array.from({ length: 256 * 1024 + 1 }, () => 0),
	]) {
		state = invalid;
		assert.deepEqual(await store.load(), { status: "unavailable" });
	}
	const accessor = [0];
	Object.defineProperty(accessor, "0", {
		get() {
			throw new Error("unexpected getter");
		},
	});
	state = accessor;
	assert.deepEqual(await store.load(), { status: "unavailable" });
});

test("competing writers cannot both commit the same revision", async () => {
	const sqlite = new DatabaseSync(":memory:");
	const database = {
		async execute(query: string, ...args: unknown[]) {
			return sqlite.prepare(query).all(...(args as SQLInputValue[]));
		},
	};
	try {
		const first = createSqliteAtomicQueueStore({ database, queueKey: "queue" });
		const second = createSqliteAtomicQueueStore({
			database,
			queueKey: "queue",
		});
		const results = await Promise.all([
			first.compareAndSwap(0, new Uint8Array([1])),
			second.compareAndSwap(0, new Uint8Array([2])),
		]);
		assert.deepEqual(results.map((result) => result.status).sort(), [
			"committed",
			"unknown",
		]);
		const loaded = await first.load();
		assert.equal(loaded.status, "available");
		if (loaded.status === "available") assert.equal(loaded.revision, 1);
	} finally {
		sqlite.close();
	}
});

test("committed state survives closing and reopening the SQLite database", async () => {
	const directory = mkdtempSync(join(tmpdir(), "hobo-queue-store-"));
	const path = join(directory, "queue.sqlite");
	const connection = (sqlite: DatabaseSync) => ({
		async execute(query: string, ...args: unknown[]) {
			return sqlite.prepare(query).all(...(args as SQLInputValue[]));
		},
	});
	try {
		const first = new DatabaseSync(path);
		const writer = createSqliteAtomicQueueStore({
			database: connection(first),
			queueKey: "queue",
		});
		assert.deepEqual(
			await writer.compareAndSwap(0, new Uint8Array([4, 0, 8])),
			{ status: "committed" },
		);
		first.close();
		const reopened = new DatabaseSync(path);
		try {
			const reader = createSqliteAtomicQueueStore({
				database: connection(reopened),
				queueKey: "queue",
			});
			assert.deepEqual(await reader.load(), {
				status: "available",
				revision: 1,
				bytes: new Uint8Array([4, 0, 8]),
			});
		} finally {
			reopened.close();
		}
	} finally {
		rmSync(directory, { recursive: true, force: true });
	}
});

test("timed-out database calls retain bounded capacity until they settle", async () => {
	vi.useFakeTimers();
	try {
		let calls = 0;
		const database = {
			execute(): Promise<readonly Record<string, unknown>[]> {
				calls++;
				return new Promise(() => {});
			},
		};
		const store = createSqliteAtomicQueueStore({ database, queueKey: "queue" });
		const pending = Array.from({ length: 32 }, () => store.load());
		await Promise.resolve();
		vi.advanceTimersByTime(10_000);
		const outcomes = await Promise.all(pending);
		assert.ok(outcomes.every((outcome) => outcome.status === "unavailable"));
		assert.deepEqual(await store.load(), { status: "unavailable" });
		assert.equal(calls, 32);
	} finally {
		vi.useRealTimers();
	}
});

test("capacity becomes available after timed-out calls settle", async () => {
	vi.useFakeTimers();
	let release: (() => void) | undefined;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const database = {
		async execute(): Promise<readonly Record<string, unknown>[]> {
			await gate;
			return [];
		},
	};
	try {
		const store = createSqliteAtomicQueueStore({ database, queueKey: "queue" });
		const pending = Array.from({ length: 32 }, () => store.load());
		await vi.advanceTimersByTimeAsync(10_000);
		assert.ok(
			(await Promise.all(pending)).every(
				(outcome) => outcome.status === "unavailable",
			),
		);
		assert.deepEqual(await store.load(), { status: "unavailable" });
		release?.();
		await vi.advanceTimersByTimeAsync(0);
		assert.deepEqual(await store.load(), { status: "missing" });
	} finally {
		vi.useRealTimers();
	}
});

test("a write that commits after timeout is reconciled by reading its revision", async () => {
	vi.useFakeTimers();
	const sqlite = new DatabaseSync(":memory:");
	let release: (() => void) | undefined;
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const database = {
		async execute(query: string, ...args: unknown[]) {
			if (query.startsWith("INSERT")) await gate;
			return sqlite.prepare(query).all(...(args as SQLInputValue[]));
		},
	};
	try {
		const store = createSqliteAtomicQueueStore({ database, queueKey: "queue" });
		const pending = store.compareAndSwap(0, new Uint8Array([9]));
		await vi.advanceTimersByTimeAsync(10_000);
		assert.deepEqual(await pending, { status: "unknown" });
		release?.();
		await vi.advanceTimersByTimeAsync(0);
		assert.deepEqual(await store.load(), {
			status: "available",
			revision: 1,
			bytes: new Uint8Array([9]),
		});
	} finally {
		sqlite.close();
		vi.useRealTimers();
	}
});

test("the async queue host recovers a lost write and preserves bytes and attributes", async () => {
	const sqlite = new DatabaseSync(":memory:");
	let loseResponse = true;
	const database = {
		async execute(query: string, ...args: unknown[]) {
			const rows = sqlite.prepare(query).all(...(args as SQLInputValue[]));
			if (loseResponse && query.startsWith("INSERT")) {
				loseResponse = false;
				throw new Error("response lost");
			}
			return rows;
		},
	};
	const limits = {
		...DURABLE_QUEUE_MAX_LIMITS,
		nameBytes: 32,
		payloadBytes: 64,
		attributeCount: 2,
		attributeBytes: 32,
		batchSize: 2,
		leaseMs: 100,
		operationWindowMs: 10_000,
		retainedMessages: 4,
		retainedReceipts: 20,
		deliveryAttempts: 2,
	};
	const store = createSqliteAtomicQueueStore({ database, queueKey: "queue" });
	const queue = createAtomicDurableQueue({ store, limits, now: () => 1000 });
	const host = createDurableQueueWitHost(queue, {
		limits,
		maxInFlight: 2,
		timeoutMs: 5000,
		now: () => 1000,
		authorize: () => true,
	});
	const enqueue = {
		operation: { id: "v1.10000.abcdefghijklmn01", expiresAtMs: 10000n },
		message: {
			idempotencyKey: "job",
			body: new Uint8Array([0, 255, 7]),
			attributes: [{ key: "kind", value: "example" }],
		},
	};
	try {
		assert.equal((await host.enqueue(enqueue)).tag, "unknown");
		assert.equal((await host.enqueue(enqueue)).tag, "committed");
		const delivery = await host.dequeue({
			operation: { id: "v1.10000.abcdefghijklmn02", expiresAtMs: 10000n },
			maxMessages: 1,
			visibilityTimeoutMs: 10n,
		});
		assert.equal(delivery.tag, "committed");
		if (delivery.tag === "committed") {
			assert.equal(delivery.val.length, 1);
			assert.deepEqual(delivery.val[0]?.body, new Uint8Array([0, 255, 7]));
			assert.deepEqual(delivery.val[0]?.attributes, [
				{ key: "kind", value: "example" },
			]);
		}
	} finally {
		sqlite.close();
	}
});
