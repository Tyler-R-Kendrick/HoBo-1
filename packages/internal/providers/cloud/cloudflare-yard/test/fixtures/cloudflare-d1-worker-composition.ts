import { DURABLE_QUEUE_MAX_LIMITS } from "@hobo/core";
import {
	encodeRecordKey,
	parseCanonicalRecord,
	parseDatasetSchema,
} from "@hobo/data-core";
import {
	createDurableMessagingLifecycle,
	createDurableMessagingLimitsGrant,
} from "@hobo/runtime-core/durable-messaging-host";
import { createCloudflareD1DocumentWorkerHost } from "../../src/cloudflare-d1-document.js";
import { createCloudflareD1QueueWorkerHost } from "../../src/cloudflare-d1-queue.js";
import { createCloudflareD1TopicWorkerHost } from "../../src/cloudflare-d1-topic-bus-runtime.js";
import {
	bindleCloudflareWorker,
	type CloudflareBindleEntrypoint,
	cloudflareBindings,
} from "../../src/cloudflare-runtime.js";

const schema = parseDatasetSchema({
	name: "orders",
	version: 1,
	fields: [{ name: "id", type: "string", nullable: false }],
	keyFields: ["id"],
	open: false,
});
const key = encodeRecordKey(
	schema,
	parseCanonicalRecord(schema, { id: "one" }),
);
const entrypoint: CloudflareBindleEntrypoint = (context) => async () => {
	const bindings = cloudflareBindings(context);
	const document = bindings.data("records");
	await document.initialize();
	const record = await document.records.read({
		dataset: "orders",
		tenant: "tenant-a",
		key,
	});
	const queued = await bindings.queue("jobs").enqueue({
		operation: { id: "v1.10000.abcdefghijklmn01", expiresAtMs: 10000n },
		message: {
			idempotencyKey: "job",
			body: new Uint8Array([3]),
			attributes: [],
		},
	});
	const published = await bindings.topic("orders").publish({
		operation: { id: "v1.10000.abcdefghijklmn02", expiresAtMs: 10000n },
		message: {
			id: "event",
			subject: "created",
			payload: new Uint8Array([4]),
			attributes: [],
		},
	});
	return Response.json({
		record,
		queued: queued.tag,
		published: published.tag,
	});
};
const topic = {
	provider: "cloudflare",
	option: "d1-durable-topic-bus",
	config: {
		consistency: "primary",
		maxSnapshotBytes: 262_144,
		topics: ["dead", "orders"],
	},
};
export const application = {
	name: "shop",
	resources: {
		dead: {
			kind: "topic",
			name: "dead",
			stableId: "topic:dead",
			declaredAllow: ["publish"],
			dependsOn: [],
			annotations: [topic],
		},
		orders: {
			kind: "topic",
			name: "orders",
			stableId: "topic:orders",
			declaredAllow: ["publish"],
			dependsOn: [],
			annotations: [topic],
		},
		jobs: {
			kind: "queue",
			name: "jobs",
			stableId: "queue:jobs",
			declaredAllow: ["enqueue"],
			dependsOn: [],
			annotations: [
				{
					provider: "cloudflare",
					option: "d1-durable-queue",
					config: { maxLogEvents: 512, maxLogBytes: 262_144 },
				},
			],
		},
		records: {
			kind: "data",
			name: "records",
			stableId: "data:records",
			declaredAllow: ["read"],
			dependsOn: [],
			annotations: [
				{
					provider: "cloudflare",
					option: "d1-document",
					config: { profile: "data.document/v1" },
				},
			],
		},
		web: {
			kind: "web",
			name: "web",
			stableId: "web:web",
			declaredAllow: [],
			dependsOn: ["topic", "topic", "queue", "data"],
			annotations: [
				{
					provider: "hobo",
					option: "session-replay",
					config: { enabled: false },
				},
			],
		},
	},
	edges: ["dead", "orders", "jobs", "records"].map((to) => ({
		from: "web",
		to,
	})),
	requirements: {},
	entrypoint: (name: string) => (name === "web" ? entrypoint : undefined),
};
export default bindleCloudflareWorker(application, "web", {
	...createCloudflareD1DocumentWorkerHost({
		maxInFlight: 2,
		timeoutMs: 5000,
		verifyStorage: () => true,
		verifyRecords: () => true,
	}),
	...createCloudflareD1QueueWorkerHost({
		queueKey: ({ resourceName }) => resourceName,
		limits: DURABLE_QUEUE_MAX_LIMITS,
		maxInFlight: 2,
		timeoutMs: 5000,
		now: () => 1000,
		verify: () => true,
	}),
	...createCloudflareD1TopicWorkerHost({
		bus: {
			scope: { tenant: "tenant", instance: "shop" },
			semanticDigest: `sha256:${"a".repeat(64)}`,
			now: () => 1000,
			authorize: () => true,
		},
		busKey: () => "topics",
		subscriptions: () => [],
		host: {
			lifecycle: createDurableMessagingLifecycle(),
			limitsGrant: createDurableMessagingLimitsGrant(),
			verify: () => true,
		},
	}),
});
