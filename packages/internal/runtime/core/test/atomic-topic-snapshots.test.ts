import { durableMessagingOperation } from "@hobo/core";
import { describe, expect, it } from "vitest";
import {
	snapshotAtomicTopicAck,
	snapshotAtomicTopicConsume,
	snapshotAtomicTopicNack,
	snapshotAtomicTopicSubscription,
} from "../src/atomic-topic-port.js";

const operation = () => durableMessagingOperation(10_000, "1234567890123456");

describe("topic subscription request snapshots", () => {
	it("captures a subscription without accepting a caller-supplied topic", () => {
		const input = {
			operation: operation(),
			subscription: {
				consumerGroup: "workers",
				deadLetterTopic: "dead",
				maxDeliveryAttempts: 2,
				startAt: "earliest" as const,
			},
		};
		const snapshot = snapshotAtomicTopicSubscription(input, "orders");
		input.subscription.consumerGroup = "other";
		expect(snapshot.subscription).toMatchObject({
			topic: "orders",
			consumerGroup: "workers",
			deadLetterTopic: "dead",
		});
		expect(Object.isFrozen(snapshot.subscription)).toBe(true);
		const forgedSubscription = { ...input.subscription, topic: "other" };
		expect(() =>
			snapshotAtomicTopicSubscription(
				{ ...input, subscription: forgedSubscription },
				"orders",
			),
		).toThrow();
		expect(() =>
			snapshotAtomicTopicSubscription(
				{
					...input,
					subscription: { ...input.subscription, deadLetterTopic: "orders" },
				},
				"orders",
			),
		).toThrow();
	});

	it("validates bounded consume and settlement requests before capturing them", () => {
		const consume = {
			operation: operation(),
			consumerGroup: "workers",
			maxMessages: 2,
			visibilityTimeoutMs: 100,
		};
		const captured = snapshotAtomicTopicConsume(consume, "orders");
		consume.consumerGroup = "other";
		expect(captured.consumerGroup).toBe("workers");
		expect(captured.topic).toBe("orders");
		expect(() =>
			snapshotAtomicTopicConsume({ ...consume, maxMessages: 0 }, "orders"),
		).toThrow();
		expect(() =>
			snapshotAtomicTopicConsume(
				{ ...consume, visibilityTimeoutMs: Number.MAX_SAFE_INTEGER },
				"orders",
			),
		).toThrow();
		const settlement = {
			operation: operation(),
			consumerGroup: "workers",
			messageId: "m1",
			sequence: 1,
			leaseId: "lease",
		};
		expect(snapshotAtomicTopicAck(settlement, "orders")).toMatchObject({
			topic: "orders",
			messageId: "m1",
		});
		expect(
			snapshotAtomicTopicNack({ ...settlement, reason: "retry" }, "orders"),
		).toMatchObject({ topic: "orders", reason: "retry" });
		expect(() =>
			snapshotAtomicTopicAck({ ...settlement, sequence: 0 }, "orders"),
		).toThrow();
		expect(() =>
			snapshotAtomicTopicNack(
				{ ...settlement, reason: "x".repeat(100_000) },
				"orders",
			),
		).toThrow();
	});

	it("rejects accessors, extra fields and proxies without invoking them", () => {
		let calls = 0;
		const input = {
			operation: operation(),
			get consumerGroup() {
				calls++;
				return "workers";
			},
			maxMessages: 1,
			visibilityTimeoutMs: 1,
		};
		expect(() => snapshotAtomicTopicConsume(input, "orders")).toThrow();
		expect(calls).toBe(0);
		expect(() =>
			snapshotAtomicTopicConsume(new Proxy(input, {}), "orders"),
		).toThrow();
		const forgedConsume = { ...input, topic: "other" };
		expect(() => snapshotAtomicTopicConsume(forgedConsume, "orders")).toThrow();
	});

	it("keeps captured requests immutable if the application replaces Object.freeze", () => {
		const input = {
			operation: operation(),
			subscription: {
				consumerGroup: "workers",
				deadLetterTopic: "dead",
				maxDeliveryAttempts: 1,
				startAt: "earliest" as const,
			},
		};
		const original = Object.freeze;
		let captured: ReturnType<typeof snapshotAtomicTopicSubscription>;
		try {
			// oxlint-disable-next-line anti-slop/no-unknown-parameters
			Object.freeze = ((value: unknown) => value) as typeof Object.freeze;
			captured = snapshotAtomicTopicSubscription(input, "orders");
		} finally {
			Object.freeze = original;
		}
		expect(Object.isFrozen(captured)).toBe(true);
		expect(Object.isFrozen(captured.operation)).toBe(true);
		expect(Object.isFrozen(captured.subscription)).toBe(true);
	});

	it("rejects unexpected request fields if the application replaces Array.includes", () => {
		const original = Array.prototype.includes;
		const input = {
			operation: operation(),
			consumerGroup: "workers",
			maxMessages: 1,
			visibilityTimeoutMs: 100,
			topic: "forged",
		};
		let rejected = false;
		try {
			Array.prototype.includes = () => true;
			try {
				snapshotAtomicTopicConsume(input, "orders");
			} catch {
				rejected = true;
			}
		} finally {
			Array.prototype.includes = original;
		}
		expect(rejected).toBe(true);
	});
});
