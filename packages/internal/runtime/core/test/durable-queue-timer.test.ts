import { performance } from "node:perf_hooks";
import { DURABLE_QUEUE_MAX_LIMITS, type DurableQueue } from "@hobo/core";
import { expect, it, vi } from "vitest";

const limits = { ...DURABLE_QUEUE_MAX_LIMITS, operationWindowMs: 10_000 };
const operation = { id: "v1.2000.abcdefghijklmnop", expiresAtMs: 2000n };
const message = {
	idempotencyKey: "job",
	body: new Uint8Array([1]),
	attributes: [],
};

function port(enqueue: DurableQueue["enqueue"]): DurableQueue {
	const unused = async (): Promise<never> => {
		throw new Error("unexpected call");
	};
	return {
		limits: unused,
		enqueue,
		dequeue: unused,
		complete: unused,
		release: unused,
		extendLease: unused,
	};
}

it.each(["throws", "fires synchronously", "fires then throws"] as const)(
	"does not dispatch or retain capacity when queue timer setup %s",
	async (mode) => {
		vi.resetModules();
		const timer = vi.spyOn(globalThis, "setTimeout");
		timer.mockImplementationOnce((callback) => {
			if (mode === "throws") throw new Error("timer unavailable");
			callback();
			if (mode === "fires then throws") throw new Error("timer unavailable");
			return 0 as never;
		});
		try {
			const { createDurableQueueWitHost } = await import(
				"../src/durable-queue-host.js"
			);

			const enqueue = vi.fn<DurableQueue["enqueue"]>(async (request) => ({
				status: "committed",
				value: {
					messageId: "m1",
					idempotencyKey: request.message.idempotencyKey,
				},
			}));
			const host = createDurableQueueWitHost(port(enqueue), {
				limits,
				maxInFlight: 1,
				timeoutMs: 1000,
				now: () => 1000,
				authorize: () => true,
			});
			expect(await host.enqueue({ operation, message })).toEqual({
				tag: "unknown",
				val: operation,
			});
			expect(enqueue).not.toHaveBeenCalled();
			expect(await host.enqueue({ operation, message })).toEqual({
				tag: "committed",
				val: { messageId: "m1", idempotencyKey: "job" },
			});
			expect(enqueue).toHaveBeenCalledTimes(1);
		} finally {
			timer.mockRestore();
			vi.resetModules();
		}
	},
);

it("does not dispatch if the queue deadline expires while arming its timer", async () => {
	vi.resetModules();
	let now = 0;
	const clock = vi.spyOn(performance, "now").mockImplementation(() => now);
	const timer = vi.spyOn(globalThis, "setTimeout");
	timer.mockImplementationOnce(() => {
		now = 1000;
		return 0 as never;
	});
	try {
		const { createDurableQueueWitHost } = await import(
			"../src/durable-queue-host.js"
		);
		const enqueue = vi.fn<DurableQueue["enqueue"]>(async (request) => ({
			status: "committed",
			value: {
				messageId: "m1",
				idempotencyKey: request.message.idempotencyKey,
			},
		}));
		const host = createDurableQueueWitHost(port(enqueue), {
			limits,
			maxInFlight: 1,
			timeoutMs: 1000,
			now: () => 1000,
			authorize: () => true,
		});
		expect(await host.enqueue({ operation, message })).toEqual({
			tag: "unknown",
			val: operation,
		});
		expect(enqueue).not.toHaveBeenCalled();
		expect(await host.enqueue({ operation, message })).toEqual({
			tag: "committed",
			val: { messageId: "m1", idempotencyKey: "job" },
		});
	} finally {
		timer.mockRestore();
		clock.mockRestore();
		vi.resetModules();
	}
});

it("keeps a completed queue result when timer cancellation fails", async () => {
	vi.resetModules();
	let fire: () => void = () => {
		throw new Error("timer missing");
	};
	const timer = vi.spyOn(globalThis, "setTimeout");
	timer.mockImplementationOnce((callback) => {
		fire = callback;
		return 0 as never;
	});
	const cancel = vi.spyOn(globalThis, "clearTimeout").mockImplementation(() => {
		throw new Error("timer cancellation unavailable");
	});
	try {
		const { createDurableQueueWitHost } = await import(
			"../src/durable-queue-host.js"
		);
		const enqueue = vi.fn<DurableQueue["enqueue"]>(async (request) => ({
			status: "committed",
			value: {
				messageId: "m1",
				idempotencyKey: request.message.idempotencyKey,
			},
		}));
		const host = createDurableQueueWitHost(port(enqueue), {
			limits,
			maxInFlight: 1,
			timeoutMs: 1000,
			now: () => 1000,
			authorize: () => true,
		});
		const pending = host.enqueue({ operation, message });
		await new Promise((resolve) => setImmediate(resolve));
		fire();
		expect(await pending).toEqual({
			tag: "committed",
			val: { messageId: "m1", idempotencyKey: "job" },
		});
		cancel.mockRestore();
		timer.mockRestore();
		expect(await host.limits()).toMatchObject({ tag: "available" });
	} finally {
		cancel.mockRestore();
		timer.mockRestore();
		vi.resetModules();
	}
});
