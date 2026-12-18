import { DURABLE_QUEUE_MAX_LIMITS } from "@hobo/core";
import { createRivetDurableQueueActor } from "@hobo/runtime-rivet";
import { setup } from "rivetkit";
import { createClient } from "rivetkit/client";
import { bindle } from "../../../../../core/bindles/src/bindle.ts";
import { sessionReplay } from "../../../../../core/bindles/src/session-replay.ts";
import {
	bindRivetBindleMessagingEntrypoint,
	createRivetBindleMessagingApplication,
} from "../../src/rivet-bindle-messaging.ts";
import { createRivetKvRecordBinding } from "../../src/rivet-kv-record.ts";
import { createRivetAsyncKvActor } from "../../src/rivet-kv-runtime.ts";

export const testRivetToken = "local-test-token";
export const environmentDigest = `sha256:${"d".repeat(64)}`;
const expiry = Number(process.env.HOBO_TEST_TOPIC_EXPIRY);
if (!Number.isSafeInteger(expiry))
	throw new Error("test operation expiry is missing");
const applicationKind = process.env.HOBO_TEST_APP_KIND;
if (applicationKind !== "web" && applicationKind !== "ui")
	throw new Error("test application kind must be web or ui");
export const queue = createRivetDurableQueueActor({
	actorName: "jobs",
	queueKey: "jobs",
	semanticDigest: environmentDigest,
	allow: ["enqueue"],
	limits: DURABLE_QUEUE_MAX_LIMITS,
	now: Date.now,
	maxInFlight: 2,
	timeoutMs: 5000,
	authorize: ({ actorKey }) => actorKey[0] === "tenant-a",
});
export const kvActor = createRivetAsyncKvActor({
	actorName: "settings-actor",
	semanticDigest: environmentDigest,
	verifyIngress: ({ actorKey }) => actorKey[0] === "tenant-a",
	authorize: ({ actorKey }) => actorKey[0] === "tenant-a",
});
let queueClient;
const queueHandle = () => {
	queueClient ??= createClient({
		endpoint: process.env.RIVET_ENDPOINT,
		token: testRivetToken,
		disableMetadataLookup: true,
	});
	return queueClient.jobs.getOrCreate(["tenant-a", "jobs"]);
};
const transport = {
	limits: () => queueHandle().limits(),
	enqueue: (input) => queueHandle().enqueue(input),
	dequeue: (input) => queueHandle().dequeue(input),
	complete: (input) => queueHandle().complete(input),
	release: (input) => queueHandle().release(input),
	extendLease: (input) => queueHandle().extendLease(input),
};
const shop = bindle("shop", (b) => {
	const jobs = b.queue().allow("enqueue");
	const settings = b.kv().allow("get", "set");
	return {
		jobs,
		settings,
		web: b[applicationKind]()
			.with(sessionReplay({ enabled: false }))
			.dependsOn(jobs, settings),
	};
});
const kvTransport = {
	actorName: kvActor.actorName,
	actorId: "settings-id",
	actorKey: ["tenant-a", "settings"],
	semanticDigest: kvActor.semanticDigest,
	verifyTransport: () => true,
	fetch: (path, init) => {
		queueHandle();
		return queueClient["settings-actor"]
			.getOrCreate(["tenant-a", "settings"])
			.fetch(path, init);
	},
};
const kvBinding = createRivetKvRecordBinding({
	actorName: "web",
	resourceName: "settings",
	graph: {
		bindleName: shop.name,
		applicationName: "web",
		resources: shop.resources,
		edges: shop.edges,
	},
	storage: kvActor,
	transport: kvTransport,
	maxInFlight: 2,
	timeoutMs: 5000,
	verifyScope: ({ storage, transport: selected }) =>
		storage === kvActor && selected.fetch === kvTransport.fetch,
	verifyKv: () => true,
});
export const composition = createRivetBindleMessagingApplication({
	mode: "topicless",
	actorName: "web",
	environmentDigest,
	verifyScope: () => true,
	authorize: ({ actorKey }) => actorKey[0] === "tenant-a",
	bindle: {
		bindleName: shop.name,
		applicationName: "web",
		resources: shop.resources,
		edges: shop.edges,
		bindings: [],
	},
	queues: [
		{ resourceName: "jobs", queue, transport, maxInFlight: 2, timeoutMs: 5000 },
	],
	kv: [kvBinding],
	now: Date.now,
	verifyQueue: ({ queue: actor, port }) =>
		actor === queue && port === transport,
	application: (queues, _documents, kv) => async () => {
		const store = kv.wit("settings");
		const written = await store.set(
			"greeting",
			new TextEncoder().encode("hello"),
		);
		const read = await store.get("greeting");
		if (written.tag !== "ok" || read.tag !== "ok" || !read.val)
			throw new Error("KV operation failed");
		const outcome = await queues.queue("jobs").enqueue({
			operation: {
				id: `v1.${expiry}.queuenonce123456`,
				expiresAtMs: BigInt(expiry),
			},
			message: {
				idempotencyKey: "order-job",
				body: new Uint8Array([1, 255]),
				attributes: [],
			},
		});
		return Response.json({
			queueTag: outcome.tag,
			kvValue: new TextDecoder().decode(read.val),
		});
	},
});
export const application = composition.application;
export const deployed = bindRivetBindleMessagingEntrypoint(shop, composition);
export const registry = setup({
	use: {
		web: application.http.actor,
		jobs: queue.actor,
		[kvActor.actorName]: kvActor.actor,
	},
	noWelcome: true,
	startEngine: false,
	token: testRivetToken,
	shutdown: { gracePeriodMs: 2000 },
});
