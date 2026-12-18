import { durableMessagingOperation } from "@hobo/core";
import {
	createDurableMessagingLifecycle,
	createDurableMessagingLimitsGrant,
} from "@hobo/runtime-core/durable-messaging-host";
import type { CloudflareD1QueueDatabase } from "../../src/cloudflare-d1-queue.js";
import {
	createCloudflareD1TopicBusPort,
	createCloudflareD1TopicBusScope,
} from "../../src/cloudflare-d1-topic-bus-runtime.js";

export default {
	async fetch(_request: Request, env: { DB: CloudflareD1QueueDatabase }) {
		let loseNextUpdate = false;
		const database: CloudflareD1QueueDatabase = {
			prepare(query) {
				return {
					bind(...values) {
						return {
							async all() {
								const result = await env.DB.prepare(query)
									.bind(...values)
									.all();
								if (loseNextUpdate && query.startsWith("UPDATE")) {
									loseNextUpdate = false;
									throw new Error("response lost");
								}
								return result;
							},
						};
					},
				};
			},
		};
		const base = {
			database,
			busKey: "topics",
			scope: { tenant: "tenant", instance: "shop" },
			semanticDigest: `sha256:${"a".repeat(64)}`,
			now: () => 1000,
			authorize: () => true,
		};
		const orders = createCloudflareD1TopicBusPort({
			...base,
			topic: "orders",
			additionalTopics: ["dead"],
		}).port;
		const dead = createCloudflareD1TopicBusPort({
			...base,
			topic: "dead",
			additionalTopics: ["orders"],
		}).port;
		const op = (id: string) =>
			durableMessagingOperation(10_000, id.padStart(16, "0"));
		const subscription = await orders.ensureSubscription({
			operation: op("1"),
			subscription: {
				topic: "orders",
				consumerGroup: "worker",
				deadLetterTopic: "dead",
				maxDeliveryAttempts: 1,
				startAt: "earliest",
			},
		});
		loseNextUpdate = true;
		const publish = await orders.publish({
			operation: op("2"),
			topic: "orders",
			message: {
				id: "m1",
				subject: "created",
				payload: new Uint8Array([0, 255]),
				attributes: [],
			},
		});
		const replay = await orders.publish({
			operation: op("2"),
			topic: "orders",
			message: {
				id: "m1",
				subject: "created",
				payload: new Uint8Array([0, 255]),
				attributes: [],
			},
		});
		const consumed = await orders.consume({
			operation: op("3"),
			topic: "orders",
			consumerGroup: "worker",
			maxMessages: 1,
			visibilityTimeoutMs: 100,
		});
		if (consumed.status !== "committed" || !consumed.value[0])
			throw new Error("delivery missing");
		const delivery = consumed.value[0];
		const nack = await orders.nack({
			operation: op("4"),
			topic: "orders",
			consumerGroup: "worker",
			messageId: "m1",
			sequence: delivery.sequence,
			leaseId: delivery.leaseId,
			reason: "failed",
		});
		const deadSubscription = await dead.ensureSubscription({
			operation: op("5"),
			subscription: {
				topic: "dead",
				consumerGroup: "review",
				deadLetterTopic: "orders",
				maxDeliveryAttempts: 1,
				startAt: "earliest",
			},
		});
		const received = await dead.consume({
			operation: op("6"),
			topic: "dead",
			consumerGroup: "review",
			maxMessages: 1,
			visibilityTimeoutMs: 100,
		});
		const graph = {
			bindleName: "shop",
			applicationName: "web",
			resources: {
				web: {
					name: "web",
					kind: "application",
					declaredAllow: [],
					dependsOn: ["topic", "topic"],
				},
				orders: {
					name: "orders",
					kind: "topic",
					declaredAllow: ["publish"],
					dependsOn: [],
				},
				dead: {
					name: "dead",
					kind: "topic",
					declaredAllow: ["publish"],
					dependsOn: [],
				},
			},
			edges: [
				{ from: "web", to: "orders" },
				{ from: "web", to: "dead" },
			],
			bindings: [
				{ resourceName: "orders", topic: "orders", subscriptions: [] },
				{ resourceName: "dead", topic: "dead", subscriptions: [] },
			],
		} as const;
		const bus = { ...base, topic: "orders", additionalTopics: ["dead"] };
		const app = createCloudflareD1TopicBusScope({
			bus,
			graph,
			host: {
				lifecycle: createDurableMessagingLifecycle(),
				limitsGrant: createDurableMessagingLimitsGrant(),
				verify: (claim) =>
					claim.database === database && claim.busKey === "topics",
			},
		});
		const input = {
			operation: { id: op("7").id, expiresAtMs: 10000n },
			message: {
				id: "m2",
				subject: "created",
				payload: new Uint8Array([9]),
				attributes: [],
			},
		};
		const bound = await app.topic("orders").publish(input);
		const boundDead = await app.topic("dead").publish({
			...input,
			operation: { id: op("9").id, expiresAtMs: 10000n },
			message: { ...input.message, id: "m3" },
		});
		const deniedScope = createCloudflareD1TopicBusScope({
			bus,
			graph,
			host: {
				lifecycle: createDurableMessagingLifecycle(),
				limitsGrant: createDurableMessagingLimitsGrant(),
				verify: (claim) => claim.busKey === "another-bus",
			},
		});
		const observer = createCloudflareD1TopicBusPort(bus).store;
		const beforeDenied = await observer.load();
		const denied = await deniedScope.topic("orders").publish({
			...input,
			operation: { id: op("8").id, expiresAtMs: 10000n },
		});
		const afterDenied = await observer.load();
		let mismatchedTopicRejected = false;
		try {
			createCloudflareD1TopicBusScope({
				bus,
				graph: {
					...graph,
					bindings: [
						{ resourceName: "orders", topic: "outside", subscriptions: [] },
						{ resourceName: "dead", topic: "dead", subscriptions: [] },
					],
				},
				host: {
					lifecycle: createDurableMessagingLifecycle(),
					limitsGrant: createDurableMessagingLimitsGrant(),
					verify: () => true,
				},
			});
		} catch (error) {
			mismatchedTopicRejected =
				error instanceof TypeError &&
				error.message === "cloudflare_d1_topic.scope_topic_mismatch";
		}
		let invalidVerifierRejected = false;
		try {
			createCloudflareD1TopicBusScope({
				bus,
				graph,
				host: {
					lifecycle: createDurableMessagingLifecycle(),
					limitsGrant: createDurableMessagingLimitsGrant(),
					verify: new Proxy(() => true, {}),
				},
			});
		} catch (error) {
			invalidVerifierRejected =
				error instanceof TypeError &&
				error.message === "cloudflare_d1_topic.invalid_verifier";
		}
		app.revoke();
		const revoked = await app.topic("orders").publish(input);
		return Response.json({
			subscription: subscription.status,
			publish: publish.status,
			replay: replay.status,
			nack: nack.status,
			deadSubscription: deadSubscription.status,
			received: received.status,
			bound: bound.tag,
			boundDead: boundDead.tag,
			denied: denied.tag,
			deniedPreservedState:
				beforeDenied.status === "available" &&
				afterDenied.status === "available" &&
				beforeDenied.revision === afterDenied.revision,
			mismatchedTopicRejected,
			invalidVerifierRejected,
			revoked: revoked.tag,
			payload:
				received.status === "committed" && received.value[0]
					? Array.from(received.value[0].message.payload)
					: [],
			source:
				received.status === "committed"
					? received.value[0]?.deadLetter?.sourceTopic
					: null,
		});
	},
};
