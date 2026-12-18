import { DURABLE_QUEUE_MAX_LIMITS } from "@hobo/core";
import { createRivetDurableQueueActor } from "@hobo/runtime-rivet";
import { setup } from "rivetkit";
import { createClient } from "rivetkit/client";
import { createRivetHttpWitQueueApplication } from "../../src/rivet-http-wit-queue.ts";

export const jobs = createRivetDurableQueueActor({
	actorName: "jobs",
	queueKey: "jobs",
	semanticDigest: `sha256:${"d".repeat(64)}`,
	allow: ["enqueue"],
	limits: {
		...DURABLE_QUEUE_MAX_LIMITS,
		payloadBytes: 64,
		retainedMessages: 4,
		retainedReceipts: 20,
	},
	now: Date.now,
	maxInFlight: 2,
	timeoutMs: 5000,
	authorize: ({ actorKey }) => actorKey[0] === "tenant-a",
});
const client = createClient({
	endpoint: process.env.RIVET_ENDPOINT ?? "http://127.0.0.1:1",
	token: "local-test-token",
	disableMetadataLookup: true,
});
const transport = client.jobs.getOrCreate(["tenant-a", "jobs"]);
const expiresAtMs = Date.now() + 60_000;
export const application = createRivetHttpWitQueueApplication({
	actorName: "web",
	queue: jobs,
	transport,
	verifyScope: (claim) => claim.queue === jobs && claim.transport === transport,
	authorizeHttp: ({ actorKey }) => actorKey[0] === "tenant-a",
	authorizeQueue: () => true,
	now: Date.now,
	maxInFlight: 2,
	timeoutMs: 5000,
	application: (queue) => async () => {
		const outcome = await queue.enqueue({
			operation: {
				id: `v1.${expiresAtMs}.abcdefghijklmn01`,
				expiresAtMs: BigInt(expiresAtMs),
			},
			message: {
				idempotencyKey: "job",
				body: new Uint8Array([0, 255, 7]),
				attributes: [{ key: "kind", value: "example" }],
			},
		});
		return Response.json(
			outcome.tag === "committed" ? outcome : { tag: outcome.tag },
		);
	},
});
export const registry = setup({
	use: { jobs: jobs.actor, web: application.http.actor },
	noWelcome: true,
	startEngine: false,
	shutdown: { gracePeriodMs: 2000 },
});
