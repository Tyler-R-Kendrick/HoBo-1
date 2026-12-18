import { DURABLE_QUEUE_MAX_LIMITS, type DurableQueue } from "@hobo/core";
import {
	createDurableMessagingLifecycle,
	createDurableMessagingLimitsGrant,
	createDurableMessagingPortMetadataGrant,
} from "@hobo/runtime-core/durable-messaging-host";
import { createDurableQueueWitHost } from "@hobo/runtime-core/durable-queue-host";
import {
	createRivetDurableQueueActor,
	createRivetDurableTopicBusActor,
	createRivetDurableTopicMetadataGrant,
} from "@hobo/runtime-rivet";
import type { createSqliteBusConformanceHost } from "../../../../runtime/rivet/test/fixtures/durable-topic-bus-conformance.js";
import type { createRivetBindleMessagingApplication } from "../../src/rivet-bindle-messaging.js";

export async function messagingFixture(
	fixture: Awaited<ReturnType<typeof createSqliteBusConformanceHost>>,
): Promise<
	Pick<
		Parameters<typeof createRivetBindleMessagingApplication>[0],
		"clientOptions" | "bus" | "hostOptions"
	> & {
		queue: ReturnType<typeof createRivetDurableQueueActor>;
		transport: ReturnType<typeof createDurableQueueWitHost>;
		sent: () => number;
	}
> {
	const clientOptions = {
		...(await fixture.open("tenant-a")),
		metadataGrant: createRivetDurableTopicMetadataGrant(),
	};
	const bus = createRivetDurableTopicBusActor({
		actorName: clientOptions.binding.actorName,
		semanticDigest: clientOptions.binding.semanticDigest,
		now: () => 1000,
		resolveScope: () => ({ tenant: "tenant-a", instance: "orders" }),
		authorize: () => true,
		authorizeInstanceScope: () => true,
		verifyIngress: () => true,
	});
	const queue = createRivetDurableQueueActor({
		actorName: "jobs",
		queueKey: "jobs",
		semanticDigest: `sha256:${"d".repeat(64)}`,
		allow: ["enqueue"],
		limits: DURABLE_QUEUE_MAX_LIMITS,
		now: () => 1000,
		maxInFlight: 2,
		timeoutMs: 1000,
		authorize: () => true,
	});
	let sent = 0;
	const port: DurableQueue = {
		limits: async () => ({ status: "available", value: queue.limits }),
		enqueue: async (input) => {
			sent++;
			return {
				status: "committed",
				value: {
					messageId: "m1",
					idempotencyKey: input.message.idempotencyKey,
				},
			};
		},
		dequeue: async () => ({ status: "committed", value: [] }),
		complete: async () => ({ status: "rejected", code: "lease-lost" }),
		release: async () => ({ status: "rejected", code: "lease-lost" }),
		extendLease: async () => ({ status: "rejected", code: "lease-lost" }),
	};
	const transport = createDurableQueueWitHost(port, {
		limits: queue.limits,
		now: () => 1000,
		maxInFlight: 2,
		timeoutMs: 1000,
		authorize: () => true,
	});

	return {
		clientOptions,
		bus,
		queue,
		transport,
		sent: () => sent,
		hostOptions: (
			topicPort: Parameters<
				Parameters<
					typeof createRivetBindleMessagingApplication
				>[0]["hostOptions"]
			>[0],
		) => {
			const portMetadataGrant = createDurableMessagingPortMetadataGrant({
				port: topicPort,
				limits: clientOptions.binding.limits,
				verify: () => true,
			});
			return {
				provisioning: {
					limitsGrant: createDurableMessagingLimitsGrant(),
					lifecycle: createDurableMessagingLifecycle(),
					portMetadataGrant,
					authorize: () => true,
				},
				application: {
					limitsGrant: createDurableMessagingLimitsGrant(),
					lifecycle: createDurableMessagingLifecycle(),
					portMetadataGrant,
					verify: () => true,
				},
			};
		},
	};
}
