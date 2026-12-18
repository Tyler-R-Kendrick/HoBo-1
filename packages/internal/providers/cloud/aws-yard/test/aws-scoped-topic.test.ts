import {
	DURABLE_MESSAGING_LIMITS,
	type DurableMessaging,
	durableMessagingOperation,
} from "@hobo/core";
import { describe, expect, it } from "vitest";
import { scopeAwsTopic } from "../src/aws-scoped-topic.js";

function fixture(publish: DurableMessaging["publish"]): DurableMessaging {
	const unsupported = async () => ({
		status: "rejected" as const,
		code: "unsupported" as const,
	});
	return {
		limits: DURABLE_MESSAGING_LIMITS,
		ensureTopic: unsupported,
		ensureSubscription: unsupported,
		publish,
		consume: unsupported,
		ack: unsupported,
		nack: unsupported,
		compact: unsupported,
		events: unsupported,
	};
}
const operation = durableMessagingOperation(10_000, "0000000000000001");
const input = () => ({
	operation,
	message: {
		id: "m1",
		subject: "created",
		payload: new Uint8Array([1, 2]),
		attributes: [],
	},
});

describe("AWS scoped topic publish", () => {
	it("binds the declared topic and snapshots caller-owned bytes", async () => {
		let captured: Parameters<DurableMessaging["publish"]>[0] | undefined;
		const port = fixture(async (request) => {
			captured = request;
			return { status: "committed", value: { messageId: "m1", sequence: 1 } };
		});
		const publisher = scopeAwsTopic(port, "orders", ["publish"], () => true);
		const source = input();
		const result = publisher.publish(source);
		source.message.payload[0] = 9;
		expect(await result).toEqual({
			status: "committed",
			value: { messageId: "m1", sequence: 1 },
		});
		expect(captured?.topic).toBe("orders");
		expect(captured?.message.payload).toEqual(new Uint8Array([1, 2]));
	});
	it("reports an in-flight publish as unknown after revocation", async () => {
		let release: (() => void) | undefined;
		let live = true;
		const port = fixture(async () => {
			await new Promise<void>((resolve) => {
				release = resolve;
			});
			return { status: "committed", value: { messageId: "m1", sequence: 1 } };
		});
		const publisher = scopeAwsTopic(port, "orders", ["publish"], () => live);
		const pending = publisher.publish(input());
		live = false;
		release?.();
		expect(await pending).toEqual({ status: "unknown", operation });
		expect(await publisher.publish(input())).toEqual({
			status: "unknown",
			operation,
		});
	});
});

describe("AWS scoped topic subscriptions", () => {
	const subscription = () => ({
		operation,
		subscription: {
			consumerGroup: "workers",
			deadLetterTopic: "dead",
			maxDeliveryAttempts: 2,
			startAt: "earliest" as const,
		},
	});
	it("authorizes the exact immutable group and dead-letter destination", async () => {
		let received:
			| Parameters<DurableMessaging["ensureSubscription"]>[0]
			| undefined;
		let checks = 0;
		const port: DurableMessaging = {
			...fixture(async () => ({ status: "rejected", code: "unsupported" })),
			async ensureSubscription(request) {
				received = request;
				return {
					status: "committed",
					value: {
						subscription: request.subscription,
						firstAvailableSequence: 1,
						historyTruncated: false,
					},
				};
			},
		};
		const scoped = scopeAwsTopic(port, "orders", ["subscribe"], (request) => {
			checks++;
			return (
				request?.kind === "ensure-subscription" &&
				request.input.subscription.consumerGroup === "workers" &&
				request.input.subscription.deadLetterTopic === "dead" &&
				Object.isFrozen(request.input.subscription)
			);
		});
		const original = subscription();
		const pending = scoped.ensureSubscription(original);
		original.subscription.consumerGroup = "other";
		expect(await pending).toMatchObject({ status: "committed" });
		expect(received?.subscription).toMatchObject({
			topic: "orders",
			consumerGroup: "workers",
			deadLetterTopic: "dead",
		});
		expect(checks).toBe(2);
		expect(await scoped.ensureSubscription(original)).toEqual({
			status: "unknown",
			operation,
		});
	});
	it("denies undeclared operations and returns unknown if authorization changes in flight", async () => {
		let permitted = true;
		let release: (() => void) | undefined;
		let calls = 0;
		const port: DurableMessaging = {
			...fixture(async () => ({ status: "rejected", code: "unsupported" })),
			async consume() {
				calls++;
				await new Promise<void>((resolve) => {
					release = resolve;
				});
				return { status: "committed", value: [] };
			},
		};
		const consume = {
			operation,
			consumerGroup: "workers",
			maxMessages: 1,
			visibilityTimeoutMs: 100,
		};
		const denied = scopeAwsTopic(port, "orders", ["publish"], () => true);
		expect(await denied.consume(consume)).toEqual({
			status: "unknown",
			operation,
		});
		expect(calls).toBe(0);
		const scoped = scopeAwsTopic(
			port,
			"orders",
			["subscribe"],
			(request) => permitted && request?.kind === "consume",
		);
		const pending = scoped.consume(consume);
		permitted = false;
		release?.();
		expect(await pending).toEqual({ status: "unknown", operation });
		expect(calls).toBe(1);
	});
	it("does not let an application replace the permission membership check", async () => {
		let calls = 0;
		const port: DurableMessaging = {
			...fixture(async () => ({ status: "rejected", code: "unsupported" })),
			async consume() {
				calls++;
				return { status: "committed", value: [] };
			},
		};
		const scoped = scopeAwsTopic(port, "orders", ["publish"], () => true);
		const original = Array.prototype.includes;
		try {
			Array.prototype.includes = () => true;
			const result = await scoped.consume({
				operation,
				consumerGroup: "workers",
				maxMessages: 1,
				visibilityTimeoutMs: 100,
			});
			expect(result).toEqual({ status: "unknown", operation });
			expect(calls).toBe(0);
		} finally {
			Array.prototype.includes = original;
		}
	});
	it("freezes the authorization claim even if an application replaces Object.freeze", async () => {
		let dispatches = 0;
		const port: DurableMessaging = {
			...fixture(async () => ({ status: "rejected", code: "unsupported" })),
			async ensureSubscription(request) {
				dispatches++;
				return {
					status: "committed",
					value: {
						subscription: request.subscription,
						firstAvailableSequence: 1,
						historyTruncated: false,
					},
				};
			},
		};
		const scoped = scopeAwsTopic(
			port,
			"orders",
			["subscribe"],
			(request) =>
				request?.kind === "ensure-subscription" &&
				Object.isFrozen(request) &&
				Object.isFrozen(request.input) &&
				Object.isFrozen(request.input.subscription),
		);
		const original = Object.freeze;
		let pending: ReturnType<typeof scoped.ensureSubscription>;
		try {
			// oxlint-disable-next-line anti-slop/no-unknown-parameters
			Object.freeze = ((value: unknown) => value) as typeof Object.freeze;
			pending = scoped.ensureSubscription(subscription());
		} finally {
			Object.freeze = original;
		}
		expect(await pending).toMatchObject({ status: "committed" });
		expect(dispatches).toBe(1);
	});
	it("checks the captured consumer group for acknowledgements and rejections", async () => {
		const seen: string[] = [];
		const port: DurableMessaging = {
			...fixture(async () => ({ status: "rejected", code: "unsupported" })),
			async ack(request) {
				seen.push(`ack:${request.consumerGroup}`);
				return {
					status: "committed",
					value: { messageId: request.messageId, sequence: request.sequence },
				};
			},
			async nack(request) {
				seen.push(`nack:${request.consumerGroup}`);
				return {
					status: "committed",
					value: {
						messageId: request.messageId,
						sequence: request.sequence,
						disposition: "released",
					},
				};
			},
		};
		const scoped = scopeAwsTopic(
			port,
			"orders",
			["subscribe"],
			(request) =>
				request !== undefined &&
				request.kind !== "ensure-subscription" &&
				request.input.consumerGroup === "workers",
		);
		const settlement = {
			operation,
			consumerGroup: "workers",
			messageId: "m1",
			sequence: 1,
			leaseId: "lease",
		};
		expect(await scoped.ack(settlement)).toMatchObject({ status: "committed" });
		expect(await scoped.nack({ ...settlement, reason: "retry" })).toMatchObject(
			{ status: "committed" },
		);
		expect(await scoped.ack({ ...settlement, consumerGroup: "other" })).toEqual(
			{ status: "unknown", operation },
		);
		expect(
			await scoped.nack({
				...settlement,
				consumerGroup: "other",
				reason: "retry",
			}),
		).toEqual({ status: "unknown", operation });
		expect(seen).toEqual(["ack:workers", "nack:workers"]);
	});
});
