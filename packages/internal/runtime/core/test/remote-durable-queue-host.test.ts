import { DURABLE_QUEUE_MAX_LIMITS, type DurableQueue } from "@hobo/core";
import { expect, test } from "vitest";
import { createDurableQueueWitHost } from "../src/durable-queue-host.js";
import { createRemoteDurableQueueWitHost } from "../src/remote-durable-queue-host.js";

const limits = {
	...DURABLE_QUEUE_MAX_LIMITS,
	nameBytes: 32,
	payloadBytes: 16,
	attributeCount: 2,
	attributeBytes: 16,
	batchSize: 2,
	leaseMs: 100,
	operationWindowMs: 5000,
};
const options = {
	limits,
	now: () => 1000,
	maxInFlight: 1,
	timeoutMs: 40,
	authorize: () => true,
};
const op = (nonce: string) => ({ id: `v1.2000.${nonce}`, expiresAtMs: 2000n });
const message = {
	idempotencyKey: "job",
	body: new Uint8Array([0, 255]),
	attributes: [{ key: "kind", value: "test" }],
};
const delivery = {
	messageId: "m1",
	leaseId: "l1",
	idempotencyKey: "job",
	body: new Uint8Array([0, 255]),
	attributes: [{ key: "kind", value: "test" }],
	leaseExpiresAtMs: 1010,
	deliveryAttempt: 1,
};
const provider: DurableQueue = {
	limits: async () => ({ status: "available", value: limits }),
	enqueue: async () => ({
		status: "committed",
		value: { messageId: "m1", idempotencyKey: "job" },
	}),
	dequeue: async () => ({ status: "committed", value: [delivery] }),
	complete: async ({ messageId, leaseId }) => ({
		status: "committed",
		value: { messageId, leaseId },
	}),
	release: async ({ messageId, leaseId }) => ({
		status: "committed",
		value: { messageId, leaseId },
	}),
	extendLease: async () => ({ status: "committed", value: delivery }),
};

test("remote async queue translates bytes, leases and receipts through both hosts", async () => {
	const remote = createDurableQueueWitHost(provider, options);
	const host = createRemoteDurableQueueWitHost(remote, options);
	expect(await host.limits()).toMatchObject({
		tag: "available",
		val: { leaseMs: 100n },
	});
	expect(
		await host.enqueue({ operation: op("abcdefghijklmn01"), message }),
	).toMatchObject({ tag: "committed", val: { messageId: "m1" } });
	expect(
		await host.dequeue({
			operation: op("abcdefghijklmn02"),
			maxMessages: 1,
			visibilityTimeoutMs: 10n,
		}),
	).toEqual({
		tag: "committed",
		val: [{ ...delivery, leaseExpiresAtMs: 1010n }],
	});
	const settlement = {
		operation: op("abcdefghijklmn03"),
		messageId: "m1",
		leaseId: "l1",
	};
	expect(await host.complete(settlement)).toMatchObject({
		tag: "committed",
		val: { messageId: "m1", leaseId: "l1" },
	});
	expect(await host.release(settlement)).toMatchObject({ tag: "committed" });
	expect(
		await host.extendLease({ ...settlement, visibilityTimeoutMs: 10n }),
	).toMatchObject({ tag: "committed", val: { leaseExpiresAtMs: 1010n } });
});

test("remote limit disagreement prevents dispatch", async () => {
	let calls = 0;
	const server = createDurableQueueWitHost(
		{
			...provider,
			enqueue: async (input) => {
				calls++;
				return provider.enqueue(input);
			},
		},
		{ ...options, limits: { ...limits, payloadBytes: 15 } },
	);
	const host = createRemoteDurableQueueWitHost(server, options);
	expect(await host.limits()).toEqual({ tag: "unavailable" });
	expect(
		await host.enqueue({ operation: op("abcdefghijklmn01"), message }),
	).toMatchObject({ tag: "unknown" });
	expect(calls).toBe(0);
});

test("contradictory or malformed remote receipts are unknown", async () => {
	const remote = createDurableQueueWitHost(provider, options);
	const host = createRemoteDurableQueueWitHost(
		{
			...remote,
			enqueue: async () => ({
				tag: "committed",
				val: { messageId: "m1", idempotencyKey: "other" },
			}),
		},
		options,
	);
	expect(
		await host.enqueue({ operation: op("abcdefghijklmn01"), message }),
	).toMatchObject({ tag: "unknown" });
	const wrongOperation = createRemoteDurableQueueWitHost(
		{
			...remote,
			enqueue: async () => ({ tag: "unknown", val: op("abcdefghijklmn02") }),
		},
		options,
	);
	expect(
		await wrongOperation.enqueue({
			operation: op("abcdefghijklmn01"),
			message,
		}),
	).toMatchObject({ tag: "unknown", val: op("abcdefghijklmn01") });
});

test("timed-out remote work keeps the client slot until it settles", async () => {
	let finish!: () => void;
	let calls = 0;
	const remote = createDurableQueueWitHost(
		{
			...provider,
			enqueue: async (input) => {
				calls++;
				await new Promise<void>((resolve) => {
					finish = resolve;
				});
				return provider.enqueue(input);
			},
		},
		{ ...options, timeoutMs: 1000 },
	);
	const host = createRemoteDurableQueueWitHost(remote, options);
	const request = { operation: op("abcdefghijklmn01"), message };
	expect(await host.enqueue(request)).toMatchObject({ tag: "unknown" });
	expect(await host.enqueue(request)).toMatchObject({ tag: "unknown" });
	expect(calls).toBe(1);
	finish();
	await new Promise((resolve) => setTimeout(resolve, 0));
	const pending = host.enqueue(request);
	await new Promise((resolve) => setTimeout(resolve, 0));
	expect(calls).toBe(2);
	finish();
	expect(await pending).toMatchObject({ tag: "committed" });
});

test("malformed remote data is rejected without invoking getters", async () => {
	const remote = createDurableQueueWitHost(provider, options);
	let invoked = false;
	const reply = Object.defineProperty({ tag: "committed" }, "val", {
		enumerable: true,
		get() {
			invoked = true;
			throw new Error("unexpected getter");
		},
	});
	const host = createRemoteDurableQueueWitHost(
		{ ...remote, enqueue: async () => reply as never },
		options,
	);
	expect(
		await host.enqueue({ operation: op("abcdefghijklmn01"), message }),
	).toMatchObject({ tag: "unknown" });
	expect(invoked).toBe(false);
	const malformedTime = createRemoteDurableQueueWitHost(
		{
			...remote,
			dequeue: async () => ({ tag: "committed", val: [delivery] }) as never,
		},
		options,
	);
	expect(
		await malformedTime.dequeue({
			operation: op("abcdefghijklmn02"),
			maxMessages: 1,
			visibilityTimeoutMs: 10n,
		}),
	).toMatchObject({ tag: "unknown" });
});

test("authorization denial prevents even the remote limits request", async () => {
	const remote = createDurableQueueWitHost(provider, options);
	let calls = 0;
	const host = createRemoteDurableQueueWitHost(
		{
			...remote,
			limits: async () => {
				calls++;
				return remote.limits();
			},
		},
		{ ...options, authorize: () => false },
	);
	expect(
		await host.enqueue({ operation: op("abcdefghijklmn01"), message }),
	).toMatchObject({ tag: "unknown" });
	expect(calls).toBe(0);
});

test("the client captures transport methods at construction", async () => {
	const transport = { ...createDurableQueueWitHost(provider, options) };
	const host = createRemoteDurableQueueWitHost(transport, options);
	transport.enqueue = async () => {
		throw new Error("replaced transport");
	};
	expect(
		await host.enqueue({ operation: op("abcdefghijklmn01"), message }),
	).toMatchObject({ tag: "committed" });
});

test("a remote invalid attempt does not resolve an earlier uncertain operation", async () => {
	const remote = createDurableQueueWitHost(provider, options);
	const host = createRemoteDurableQueueWitHost(
		{ ...remote, enqueue: async () => ({ tag: "invalid-request" }) },
		options,
	);
	const operation = op("abcdefghijklmn09");
	expect(await host.enqueue({ operation, message })).toEqual({
		tag: "unknown",
		val: operation,
	});
});
