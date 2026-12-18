import { DURABLE_QUEUE_MAX_LIMITS } from "@hobo/core";
import { createCloudflareD1QueueWorkerHost } from "../../src/cloudflare-d1-queue.js";
import {
	bindleCloudflareWorker,
	type CloudflareBindleEntrypoint,
	cloudflareBindings,
} from "../../src/cloudflare-runtime.js";

const entrypoint: CloudflareBindleEntrypoint = (context) => async () => {
	const result = await cloudflareBindings(context)
		.queue("jobs")
		.enqueue({
			operation: { id: "v1.10000.abcdefghijklmn01", expiresAtMs: 10_000n },
			message: {
				idempotencyKey: "job",
				body: new Uint8Array([4, 7]),
				attributes: [],
			},
		});
	return Response.json({ tag: result.tag });
};

export const application = {
	name: "shop",
	resources: {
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
		web: {
			kind: "web",
			name: "web",
			stableId: "web:web",
			declaredAllow: [],
			dependsOn: ["queue"],
			annotations: [
				{
					provider: "hobo",
					option: "session-replay",
					config: { enabled: false },
				},
			],
		},
	},
	edges: [{ from: "web", to: "jobs" }],
	requirements: {},
	entrypoint: (name: string) => (name === "web" ? entrypoint : undefined),
};

export default bindleCloudflareWorker(
	application,
	"web",
	createCloudflareD1QueueWorkerHost({
		queueKey: ({ resourceName }) => resourceName,
		limits: DURABLE_QUEUE_MAX_LIMITS,
		maxInFlight: 2,
		timeoutMs: 5000,
		now: () => 1000,
		verify: () => true,
	}),
);
