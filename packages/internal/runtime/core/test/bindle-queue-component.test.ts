import {
	DURABLE_QUEUE_MAX_LIMITS,
	DURABLE_QUEUE_WIT_INTERFACE,
	type DurableQueue,
} from "@hobo/core";
import { expect, it, vi } from "vitest";
import {
	type BindleQueueAsyncImports,
	instantiateBindleQueueAsync,
} from "../src/bindle-queue-component.js";
import { createDurableQueueWitHost } from "../src/durable-queue-host.js";

const limits = { ...DURABLE_QUEUE_MAX_LIMITS, operationWindowMs: 10_000 };
const input = {
	operation: { id: "v1.2000.abcdefghijklmnop", expiresAtMs: 2000n },
	message: { idempotencyKey: "job", body: new Uint8Array([1]), attributes: [] },
};
function fixture(enqueue?: DurableQueue["enqueue"]) {
	const port: DurableQueue = {
		limits: async () => ({ status: "available", value: limits }),
		enqueue:
			enqueue ??
			(async (request) => ({
				status: "committed",
				value: {
					messageId: "one",
					idempotencyKey: request.message.idempotencyKey,
				},
			})),
		dequeue: async () => ({ status: "committed", value: [] }),
		complete: async (request) => ({
			status: "committed",
			value: { messageId: request.messageId, leaseId: request.leaseId },
		}),
		release: async (request) => ({
			status: "committed",
			value: { messageId: request.messageId, leaseId: request.leaseId },
		}),
		extendLease: async () => ({ status: "rejected", code: "lease-lost" }),
	};
	return createDurableQueueWitHost(port, {
		limits,
		maxInFlight: 2,
		timeoutMs: 1000,
		now: () => 1000,
		authorize: () => true,
	});
}
const component = {
	digest: `sha256:${"a".repeat(64)}`,
	imports: [DURABLE_QUEUE_WIT_INTERFACE],
	instantiate: (_imports: BindleQueueAsyncImports) => "ready",
};

it("requires a registered host, an exact queue import and verified identity", async () => {
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
	try {
		const queue = fixture();
		await expect(
			instantiateBindleQueueAsync(queue, {
				component: { ...component, imports: ["hobo:queue/queue@0.2.0"] },
				verify: () => true,
			}),
		).rejects.toThrow("bindle_queue.async_interface_unverified");
		await expect(
			instantiateBindleQueueAsync(
				{ ...queue },
				{ component, verify: () => true },
			),
		).rejects.toThrow("bindle_queue.invalid_component");
		await expect(
			instantiateBindleQueueAsync(queue, { component, verify: () => false }),
		).rejects.toThrow("bindle_queue.async_component_unverified");
		expect(
			await instantiateBindleQueueAsync(queue, {
				component,
				verify: (candidate, actual) =>
					candidate.instantiate === component.instantiate && actual === queue,
			}),
		).toEqual({ status: "started", value: "ready" });
	} finally {
		vi.unstubAllGlobals();
	}
});

it("fences an outstanding queue mutation and future calls after uncertain startup", async () => {
	vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
	let settle: (value: Awaited<ReturnType<DurableQueue["enqueue"]>>) => void =
		() => {};
	const enqueue = vi.fn<DurableQueue["enqueue"]>(
		() =>
			new Promise((resolve) => {
				settle = resolve;
			}),
	);
	try {
		const queue = fixture(enqueue);
		let pending: ReturnType<typeof queue.enqueue> | undefined;
		const result = await instantiateBindleQueueAsync(queue, {
			component: {
				...component,
				instantiate: async () => {
					pending = queue.enqueue(input);
					await new Promise((resolve) => setImmediate(resolve));
					return "ready";
				},
			},
			verify: () => true,
		});
		expect(result).toEqual({ status: "unknown" });
		settle({
			status: "committed",
			value: { messageId: "one", idempotencyKey: "job" },
		});
		expect(await pending).toEqual({ tag: "unknown", val: input.operation });
		expect(await queue.enqueue(input)).toEqual({
			tag: "unknown",
			val: input.operation,
		});
		expect(await queue.limits()).toEqual({ tag: "unavailable" });
		expect(enqueue).toHaveBeenCalledTimes(1);
	} finally {
		vi.unstubAllGlobals();
	}
});
