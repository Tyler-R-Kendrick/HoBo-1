import { DURABLE_QUEUE_MAX_LIMITS } from "@hobo/core";
import {
	type CloudflareD1QueueDatabase,
	createCloudflareD1QueueScope,
} from "../../src/cloudflare-d1-queue.js";

const limits = {
	...DURABLE_QUEUE_MAX_LIMITS,
	nameBytes: 32,
	payloadBytes: 64,
	attributeCount: 2,
	attributeBytes: 32,
	batchSize: 2,
	leaseMs: 100,
	operationWindowMs: 10_000,
	retainedMessages: 4,
	retainedReceipts: 20,
	deliveryAttempts: 2,
};

export default {
	async fetch(request: Request, env: { DB: CloudflareD1QueueDatabase }) {
		const path = new URL(request.url).pathname;
		const database = env.DB;
		const scope = createCloudflareD1QueueScope({
			graph: {
				bindleName: "shop",
				applicationName: "web",
				resources: {
					web: {
						name: "web",
						kind: "application",
						declaredAllow: [],
						dependsOn: ["queue"],
					},
					jobs: {
						name: "jobs",
						kind: "queue",
						declaredAllow:
							path === "/forbidden-dequeue"
								? ["enqueue"]
								: ["enqueue", "dequeue"],
						dependsOn: [],
					},
				},
				edges: [{ from: "web", to: "jobs" }],
			},
			resourceName: "jobs",
			database,
			queueKey: "jobs",
			limits,
			maxInFlight: 2,
			timeoutMs: 5000,
			now: () => 1000,
			verify: (claim) =>
				path !== "/denied" &&
				claim.database === database &&
				claim.queueKey === "jobs",
		});
		const host = scope.queue;
		try {
			if (path === "/revoked") scope.revoke();
			if (path === "/enqueue" || path === "/denied" || path === "/revoked") {
				const result = await host.enqueue({
					operation: { id: "v1.10000.abcdefghijklmn01", expiresAtMs: 10000n },
					message: {
						idempotencyKey: "job",
						body: new Uint8Array([4, 7]),
						attributes: [],
					},
				});
				return Response.json({ tag: result.tag });
			}
			const result = await host.dequeue({
				operation: { id: "v1.10000.abcdefghijklmn02", expiresAtMs: 10000n },
				maxMessages: 1,
				visibilityTimeoutMs: 10n,
			});
			return Response.json({
				tag: result.tag,
				body:
					result.tag === "committed"
						? Array.from(result.val[0]?.body ?? [])
						: [],
			});
		} finally {
			scope.revoke();
		}
	},
};
