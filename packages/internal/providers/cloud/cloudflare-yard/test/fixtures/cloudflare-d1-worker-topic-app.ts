import {
	createDurableMessagingLifecycle,
	createDurableMessagingLimitsGrant,
} from "@hobo/runtime-core/durable-messaging-host";
import { createCloudflareD1TopicWorkerHost } from "../../src/cloudflare-d1-topic-bus-runtime.js";
import {
	bindleCloudflareWorker,
	type CloudflareBindleEntrypoint,
	cloudflareBindings,
} from "../../src/cloudflare-runtime.js";

const entrypoint: CloudflareBindleEntrypoint = (context) => async () => {
	const result = await cloudflareBindings(context)
		.topic("orders")
		.publish({
			operation: { id: "v1.10000.abcdefghijklmn01", expiresAtMs: 10_000n },
			message: {
				id: "order",
				subject: "created",
				payload: new Uint8Array([1]),
				attributes: [],
			},
		});
	return Response.json({ tag: result.tag });
};
const annotation = {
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
		orders: {
			kind: "topic",
			name: "orders",
			stableId: "topic:orders",
			declaredAllow: ["publish"],
			dependsOn: [],
			annotations: [annotation],
		},
		dead: {
			kind: "topic",
			name: "dead",
			stableId: "topic:dead",
			declaredAllow: ["publish"],
			dependsOn: [],
			annotations: [annotation],
		},
		web: {
			kind: "web",
			name: "web",
			stableId: "web:web",
			declaredAllow: [],
			dependsOn: ["topic", "topic"],
			annotations: [
				{
					provider: "hobo",
					option: "session-replay",
					config: { enabled: false },
				},
			],
		},
	},
	edges: [
		{ from: "web", to: "orders" },
		{ from: "web", to: "dead" },
	],
	requirements: {},
	entrypoint: (name: string) => (name === "web" ? entrypoint : undefined),
};
export default bindleCloudflareWorker(
	application,
	"web",
	createCloudflareD1TopicWorkerHost({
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
);
