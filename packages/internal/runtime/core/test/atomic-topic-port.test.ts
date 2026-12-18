import { durableMessagingOperation } from "@hobo/core";
import { describe, expect, it } from "vitest";
import { bindle } from "../../../core/bindles/src/bindle.js";
import type { AtomicTopicStore } from "../src/atomic-topic-journal.js";
import {
	createAtomicTopicBusPort,
	createAtomicTopicPort,
	inspectAtomicTopicPort,
} from "../src/atomic-topic-port.js";
import {
	createBindleTopicWitHost,
	createDurableMessagingLifecycle,
	createDurableMessagingLimitsGrant,
} from "../src/durable-messaging-host.js";

function fixture(topic = "orders", additionalTopics: readonly string[] = []) {
	let revision = 0;
	let bytes: Uint8Array | undefined;
	let loseReply = false;
	let allowed = true;
	const store: AtomicTopicStore = {
		async load() {
			return bytes === undefined
				? { status: "missing" }
				: { status: "available", revision, bytes: bytes.slice() };
		},
		async compareAndSwap(expected, value) {
			if (revision !== expected) return { status: "unknown" };
			bytes = value.slice();
			revision++;
			if (loseReply) {
				loseReply = false;
				return { status: "unknown" };
			}
			return { status: "committed" };
		},
	};
	const port = createAtomicTopicPort({
		store,
		scope: { tenant: "tenant", instance: "app" },
		semanticDigest: `sha256:${"a".repeat(64)}`,
		topic,
		additionalTopics,
		now: () => 1_000,
		authorize: () => allowed,
	});
	return {
		port,
		store,
		lose: () => {
			loseReply = true;
		},
		revoke: () => {
			allowed = false;
		},
	};
}
const message = {
	id: "m1",
	subject: "created",
	payload: new Uint8Array([0, 255]),
	attributes: [{ key: "kind", value: "order" }],
};
const op = (n: string) =>
	durableMessagingOperation(10_000, n.padStart(16, "0"));

describe("atomic topic port", () => {
	it("captures all bus topics independently of caller array methods", async () => {
		const { store } = fixture();
		const original = Object.getOwnPropertyDescriptor(Array.prototype, "filter");
		let bus: ReturnType<typeof createAtomicTopicBusPort>;
		try {
			Object.defineProperty(Array.prototype, "filter", {
				value: () => [],
				configurable: true,
			});
			bus = createAtomicTopicBusPort({
				store,
				scope: { tenant: "tenant", instance: "app" },
				semanticDigest: `sha256:${"a".repeat(64)}`,
				topic: "orders",
				additionalTopics: ["dead"],
				now: () => 1_000,
				authorize: () => true,
			});
		} finally {
			if (original) Object.defineProperty(Array.prototype, "filter", original);
		}
		expect(
			await bus.publish({ operation: op("1"), topic: "dead", message }),
		).toMatchObject({ status: "committed" });
	});
	it("routes declared topics through one journal and rejects an undeclared topic", async () => {
		const { store } = fixture();
		const bus = createAtomicTopicBusPort({
			store,
			scope: { tenant: "tenant", instance: "app" },
			semanticDigest: `sha256:${"a".repeat(64)}`,
			topic: "orders",
			additionalTopics: ["dead"],
			now: () => 1_000,
			authorize: () => true,
		});
		expect(
			(await bus.publish({ operation: op("1"), topic: "orders", message }))
				.status,
		).toBe("committed");
		expect(
			(await bus.publish({ operation: op("2"), topic: "dead", message }))
				.status,
		).toBe("committed");
		expect(
			await bus.ensureSubscription({
				operation: op("5"),
				subscription: {
					topic: "dead",
					consumerGroup: "review",
					deadLetterTopic: "orders",
					maxDeliveryAttempts: 1,
					startAt: "earliest",
				},
			}),
		).toMatchObject({ status: "committed" });
		const delivery = await bus.consume({
			operation: op("6"),
			topic: "dead",
			consumerGroup: "review",
			maxMessages: 1,
			visibilityTimeoutMs: 100,
		});
		expect(delivery.status).toBe("committed");
		if (delivery.status !== "committed" || !delivery.value[0])
			throw new Error("delivery missing");
		expect(
			await bus.ack({
				operation: op("7"),
				topic: "dead",
				consumerGroup: "review",
				messageId: message.id,
				sequence: delivery.value[0].sequence,
				leaseId: delivery.value[0].leaseId,
			}),
		).toMatchObject({ status: "committed" });
		expect(
			await bus.publish({ operation: op("3"), topic: "other", message }),
		).toEqual({ status: "unknown", operation: op("3") });
		let getterCalls = 0;
		const invalid = {
			operation: op("4"),
			get topic() {
				getterCalls++;
				return "dead";
			},
			message,
		};
		expect(await bus.publish(invalid)).toEqual({
			status: "unknown",
			operation: op("4"),
		});
		expect(getterCalls).toBe(0);
	});
	it("persists and replays a publish after its response is lost", async () => {
		const f = fixture();
		expect(inspectAtomicTopicPort(f.port)?.store).toBe(f.store);
		expect(inspectAtomicTopicPort({ ...f.port })).toBeUndefined();
		expect(
			await f.port.ensureTopic({ operation: op("1"), topic: "orders" }),
		).toEqual({ status: "committed", value: { topic: "orders" } });
		f.lose();
		const input = { operation: op("2"), topic: "orders", message };
		expect(await f.port.publish(input)).toEqual({
			status: "unknown",
			operation: input.operation,
		});
		expect(await f.port.publish(input)).toEqual({
			status: "committed",
			value: { messageId: "m1", sequence: 1 },
		});
		expect(
			await f.port.publish({
				...input,
				message: { ...message, subject: "changed" },
			}),
		).toEqual({
			status: "rejected",
			code: "operation-conflict",
		});
		expect(
			await f.port.publish({
				...input,
				operation: op("3"),
				topic: "elsewhere",
			}),
		).toEqual({ status: "unknown", operation: op("3") });
		const other = createAtomicTopicPort({
			store: f.store,
			scope: { tenant: "tenant", instance: "app" },
			semanticDigest: `sha256:${"a".repeat(64)}`,
			topic: "elsewhere",
			now: () => 1_000,
			authorize: () => true,
		});
		expect(
			await other.publish({ ...input, operation: op("4"), topic: "elsewhere" }),
		).toEqual({ status: "unknown", operation: op("4") });
		f.revoke();
		expect(await f.port.publish(input)).toEqual({
			status: "unknown",
			operation: input.operation,
		});
	});
	it("routes an explicitly bound topic through the portable application host", async () => {
		const f = fixture("tenant.orders");
		await f.port.ensureTopic({ operation: op("1"), topic: "tenant.orders" });
		const definition = bindle("shop", (b) => {
			const orders = b.topic().allow("publish");
			return {
				orders,
				web: b.web(() => () => new Response("ok")).dependsOn(orders),
			};
		});
		const app = createBindleTopicWitHost(
			f.port,
			{
				bindleName: definition.name,
				applicationName: "web",
				resources: definition.resources,
				edges: definition.edges,
				bindings: [
					{ resourceName: "orders", topic: "tenant.orders", subscriptions: [] },
				],
			},
			{
				lifecycle: createDurableMessagingLifecycle(),
				limitsGrant: createDurableMessagingLimitsGrant(),
				verify: (claim) => claim.port === f.port,
			},
		);
		expect(
			await app.topic("orders").publish({
				operation: { id: op("2").id, expiresAtMs: 10_000n },
				message,
			}),
		).toMatchObject({
			tag: "committed",
			val: { messageId: "m1", sequence: 1n },
		});
		expect(() => app.topic("other")).toThrow();
	});
	it("returns unknown for malformed input and explicitly rejects unsupported capabilities", async () => {
		const f = fixture();
		const input = {
			operation: op("2"),
			topic: "orders",
			message: { ...message, payload: new Uint8Array(8_193) },
		};
		expect(await f.port.publish(input)).toEqual({
			status: "unknown",
			operation: input.operation,
		});
		expect(
			await f.port.publish({
				...input,
				operation: { id: "invalid", expiresAtMs: 10_000 },
			}),
		).toEqual({ status: "rejected", code: "invalid-argument" });
		expect(await f.port.events({ afterSequence: 0, limit: 1 })).toEqual({
			status: "rejected",
			code: "unsupported",
		});
	});
	it("moves an exhausted delivery atomically to a declared dead-letter topic", async () => {
		const f = fixture("orders", ["dead"]);
		const sub = {
			topic: "orders",
			consumerGroup: "worker",
			deadLetterTopic: "dead",
			maxDeliveryAttempts: 1,
			startAt: "earliest" as const,
		};
		expect(
			await f.port.ensureSubscription({
				operation: op("1"),
				subscription: sub,
			}),
		).toMatchObject({ status: "committed" });
		expect(
			await f.port.publish({ operation: op("2"), topic: "orders", message }),
		).toMatchObject({ status: "committed", value: { sequence: 1 } });
		const consumed = await f.port.consume({
			operation: op("3"),
			topic: "orders",
			consumerGroup: "worker",
			maxMessages: 1,
			visibilityTimeoutMs: 100,
		});
		expect(consumed.status).toBe("committed");
		if (consumed.status !== "committed" || !consumed.value[0])
			throw new Error("delivery missing");
		const delivery = consumed.value[0];
		expect(delivery.message.payload).toEqual(message.payload);
		const nack = {
			operation: op("4"),
			topic: "orders",
			consumerGroup: "worker",
			messageId: "m1",
			sequence: delivery.sequence,
			leaseId: delivery.leaseId,
			reason: "failed",
		};
		f.lose();
		expect(await f.port.nack(nack)).toMatchObject({ status: "unknown" });
		const settled = await f.port.nack(nack);
		expect(settled).toMatchObject({
			status: "committed",
			value: { disposition: "dead-lettered", sequence: 1 },
		});
		const dead = createAtomicTopicPort({
			store: f.store,
			scope: { tenant: "tenant", instance: "app" },
			semanticDigest: `sha256:${"a".repeat(64)}`,
			topic: "dead",
			additionalTopics: ["orders"],
			now: () => 1_000,
			authorize: () => true,
		});
		expect(
			await dead.ensureSubscription({
				operation: op("5"),
				subscription: {
					topic: "dead",
					consumerGroup: "review",
					deadLetterTopic: "orders",
					maxDeliveryAttempts: 1,
					startAt: "earliest",
				},
			}),
		).toMatchObject({ status: "committed" });
		const received = await dead.consume({
			operation: op("6"),
			topic: "dead",
			consumerGroup: "review",
			maxMessages: 1,
			visibilityTimeoutMs: 100,
		});
		expect(received).toMatchObject({
			status: "committed",
			value: [
				{
					deadLetter: {
						sourceTopic: "orders",
						originalMessageId: "m1",
						cause: { kind: "nack", reason: "failed" },
					},
				},
			],
		});
	});
	it("requires the current lease to acknowledge and compact retained messages", async () => {
		const f = fixture("orders", ["dead"]);
		expect(
			await f.port.ensureSubscription({
				operation: op("1"),
				subscription: {
					topic: "orders",
					consumerGroup: "worker",
					deadLetterTopic: "dead",
					maxDeliveryAttempts: 2,
					startAt: "earliest",
				},
			}),
		).toMatchObject({ status: "committed" });
		expect(
			await f.port.publish({ operation: op("2"), topic: "orders", message }),
		).toMatchObject({ status: "committed" });
		const result = await f.port.consume({
			operation: op("3"),
			topic: "orders",
			consumerGroup: "worker",
			maxMessages: 1,
			visibilityTimeoutMs: 100,
		});
		if (result.status !== "committed" || !result.value[0])
			throw new Error("delivery missing");
		const delivery = result.value[0];
		const ack = {
			topic: "orders",
			consumerGroup: "worker",
			messageId: "m1",
			sequence: delivery.sequence,
			leaseId: delivery.leaseId,
		};
		expect(
			await f.port.ack({ ...ack, operation: op("4"), leaseId: "wrong" }),
		).toEqual({ status: "rejected", code: "lease-lost" });
		expect(
			await f.port.compact({
				operation: op("5"),
				topic: "orders",
				throughSequence: 1,
			}),
		).toEqual({ status: "rejected", code: "retention-blocked" });
		expect(await f.port.ack({ ...ack, operation: op("6") })).toEqual({
			status: "committed",
			value: { messageId: "m1", sequence: 1 },
		});
		expect(
			await f.port.compact({
				operation: op("7"),
				topic: "orders",
				throughSequence: 1,
			}),
		).toMatchObject({
			status: "committed",
			value: { topic: "orders", firstAvailableSequence: 2, removedMessages: 1 },
		});
	});
	it("requires bus-wide authority before disclosing audit events", async () => {
		const f = fixture("orders", ["dead"]);
		const options = {
			store: f.store,
			scope: { tenant: "tenant", instance: "app" },
			semanticDigest: `sha256:${"a".repeat(64)}`,
			topic: "orders",
			additionalTopics: ["dead"],
			now: () => 1_000,
			authorize: () => true,
		};
		let allowed = true;
		let checks = 0;
		const audited = createAtomicTopicPort({
			...options,
			authorizeEvents: (claim) => {
				checks++;
				return allowed && claim.topics.join(",") === "dead,orders";
			},
		});
		expect(await audited.events({ afterSequence: 0, limit: 10 })).toMatchObject(
			{ status: "ok", events: [] },
		);
		expect(
			await audited.publish({ operation: op("1"), topic: "orders", message }),
		).toMatchObject({ status: "committed" });
		const page = await audited.events({ afterSequence: 0, limit: 10 });
		expect(page).toMatchObject({
			status: "ok",
			events: [
				{ kind: "topic-created" },
				{ kind: "topic-created" },
				{ kind: "published" },
			],
		});
		expect(checks).toBeGreaterThanOrEqual(4);
		allowed = false;
		expect(await audited.events({ afterSequence: 0, limit: 10 })).toEqual({
			status: "rejected",
			code: "unavailable",
		});
		let first = true;
		const revoked = createAtomicTopicPort({
			...options,
			authorizeEvents: () => {
				const value = first;
				first = false;
				return value;
			},
		});
		expect(await revoked.events({ afterSequence: 0, limit: 10 })).toEqual({
			status: "rejected",
			code: "unavailable",
		});
		f.lose();
		allowed = true;
		expect(await audited.events({ afterSequence: 0, limit: 10 })).toEqual({
			status: "rejected",
			code: "unavailable",
		});
	});
});
