/* oxlint-disable anti-slop/no-reflect-apply */
import {
	type DurableQueue,
	type DurableQueueDelivery,
	type DurableQueueLimits,
	parseDurableQueueLimits,
} from "@hobo/core";
import {
	parseRemoteQueueLimits,
	parseRemoteQueueOutcome,
} from "./durable-queue-boundary.js";
import {
	createDurableQueueWitHost,
	type DurableQueueHostOptions,
	type DurableQueueWitHost,
} from "./durable-queue-host.js";

export function createRemoteDurableQueueWitHost(
	transport: DurableQueueWitHost,
	options: DurableQueueHostOptions,
): DurableQueueWitHost {
	const limits = parseDurableQueueLimits(options.limits);
	const authorize = options.authorize;
	const methods = {
		limits: transport.limits,
		enqueue: transport.enqueue,
		dequeue: transport.dequeue,
		complete: transport.complete,
		release: transport.release,
		extendLease: transport.extendLease,
	};
	const remote = {
		limits: () => Reflect.apply(methods.limits, transport, []),
		enqueue: (input: Parameters<DurableQueueWitHost["enqueue"]>[0]) =>
			Reflect.apply(methods.enqueue, transport, [input]),
		dequeue: (input: Parameters<DurableQueueWitHost["dequeue"]>[0]) =>
			Reflect.apply(methods.dequeue, transport, [input]),
		complete: (input: Parameters<DurableQueueWitHost["complete"]>[0]) =>
			Reflect.apply(methods.complete, transport, [input]),
		release: (input: Parameters<DurableQueueWitHost["release"]>[0]) =>
			Reflect.apply(methods.release, transport, [input]),
		extendLease: (input: Parameters<DurableQueueWitHost["extendLease"]>[0]) =>
			Reflect.apply(methods.extendLease, transport, [input]),
	};
	const operation = (
		value: Parameters<DurableQueue["complete"]>[0]["operation"],
	) => ({ id: value.id, expiresAtMs: BigInt(value.expiresAtMs) });
	const matchingLimits = (actual: DurableQueueLimits) =>
		Object.keys(limits).every(
			(key) =>
				actual[key as keyof DurableQueueLimits] ===
				limits[key as keyof DurableQueueLimits],
		);
	const port: DurableQueue = {
		async limits() {
			return { status: "available", value: limits };
		},
		async enqueue(input) {
			const message: Parameters<DurableQueueWitHost["enqueue"]>[0]["message"] =
				{
					idempotencyKey: input.message.idempotencyKey,
					body: input.message.body,
					attributes: [...input.message.attributes],
				};
			if (input.message.availableAtMs !== undefined)
				message.availableAtMs = BigInt(input.message.availableAtMs);
			const reply = await remote.enqueue({
				operation: operation(input.operation),
				message,
			});
			const parsed = parseRemoteQueueOutcome(reply, input.operation, limits, {
				kind: "enqueue",
				idempotencyKey: input.message.idempotencyKey,
			});
			if (parsed.status !== "committed") return parsed;
			if (Array.isArray(parsed.value) || !("idempotencyKey" in parsed.value))
				throw new TypeError("remote_queue.invalid_receipt");
			return {
				status: "committed",
				value: {
					messageId: parsed.value.messageId,
					idempotencyKey: parsed.value.idempotencyKey,
				},
			};
		},
		async dequeue(input) {
			const reply = await remote.dequeue({
				...input,
				operation: operation(input.operation),
				visibilityTimeoutMs: BigInt(input.visibilityTimeoutMs),
			});
			const parsed = parseRemoteQueueOutcome(reply, input.operation, limits, {
				kind: "dequeue",
				maxMessages: input.maxMessages,
			});
			if (parsed.status !== "committed") return parsed;
			if (!Array.isArray(parsed.value))
				throw new TypeError("remote_queue.invalid_delivery");
			return {
				status: "committed",
				value: parsed.value as DurableQueueDelivery[],
			};
		},
		async complete(input) {
			const reply = await remote.complete({
				...input,
				operation: operation(input.operation),
			});
			const parsed = parseRemoteQueueOutcome(reply, input.operation, limits, {
				kind: "settlement",
				messageId: input.messageId,
				leaseId: input.leaseId,
			});
			if (parsed.status !== "committed") return parsed;
			if (Array.isArray(parsed.value) || !("leaseId" in parsed.value))
				throw new TypeError("remote_queue.invalid_receipt");
			return {
				status: "committed",
				value: {
					messageId: parsed.value.messageId,
					leaseId: parsed.value.leaseId,
				},
			};
		},
		async release(input) {
			const reply = await remote.release({
				...input,
				operation: operation(input.operation),
			});
			const parsed = parseRemoteQueueOutcome(reply, input.operation, limits, {
				kind: "settlement",
				messageId: input.messageId,
				leaseId: input.leaseId,
			});
			if (parsed.status !== "committed") return parsed;
			if (Array.isArray(parsed.value) || !("leaseId" in parsed.value))
				throw new TypeError("remote_queue.invalid_receipt");
			return {
				status: "committed",
				value: {
					messageId: parsed.value.messageId,
					leaseId: parsed.value.leaseId,
				},
			};
		},
		async extendLease(input) {
			const reply = await remote.extendLease({
				...input,
				operation: operation(input.operation),
				visibilityTimeoutMs: BigInt(input.visibilityTimeoutMs),
			});
			const parsed = parseRemoteQueueOutcome(reply, input.operation, limits, {
				kind: "extension",
				messageId: input.messageId,
				leaseId: input.leaseId,
			});
			if (parsed.status !== "committed") return parsed;
			if (Array.isArray(parsed.value) || !("body" in parsed.value))
				throw new TypeError("remote_queue.invalid_delivery");
			return { status: "committed", value: parsed.value };
		},
	};
	return createDurableQueueWitHost(port, {
		...options,
		limits,
		async authorize(claim) {
			if ((await authorize(claim)) !== true) return false;
			if (claim.phase === "disclose") return true;
			const actual = parseRemoteQueueLimits(await remote.limits());
			return matchingLimits(actual) && (await authorize(claim)) === true;
		},
	});
}
