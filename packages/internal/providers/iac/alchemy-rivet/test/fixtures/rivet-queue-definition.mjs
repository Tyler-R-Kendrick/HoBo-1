import { DURABLE_QUEUE_MAX_LIMITS } from "@hobo/core";
import { createRivetDurableQueueActor } from "@hobo/runtime-rivet";
import { setup } from "rivetkit";

export const jobs = createRivetDurableQueueActor({
	actorName: "jobs",
	queueKey: "jobs",
	semanticDigest: `sha256:${"d".repeat(64)}`,
	allow: ["enqueue", "dequeue"],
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
export const registry = setup({
	use: { jobs: jobs.actor },
	noWelcome: true,
	startEngine: false,
	shutdown: { gracePeriodMs: 2000 },
});
