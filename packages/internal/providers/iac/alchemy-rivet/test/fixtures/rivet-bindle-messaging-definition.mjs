import {
	DURABLE_QUEUE_MAX_LIMITS,
	durableMessagingOperation,
} from "@hobo/core";
import {
	createDurableMessagingLifecycle,
	createDurableMessagingLimitsGrant,
	createDurableMessagingPortMetadataGrant,
} from "@hobo/runtime-core/durable-messaging-host";
import {
	createRivetDurableQueueActor,
	createRivetDurableTopicBusActor,
	createRivetDurableTopicMetadataGrant,
	RIVET_DURABLE_TOPIC_BUS_CAPABILITIES,
	RIVET_DURABLE_TOPIC_BUS_LIMITS,
} from "@hobo/runtime-rivet";
import { setup } from "rivetkit";
import { createClient } from "rivetkit/client";
import { bindle } from "../../../../../core/bindles/src/bindle.ts";
import { sessionReplay } from "../../../../../core/bindles/src/session-replay.ts";
import { createRivetBindleMessagingApplication } from "../../src/rivet-bindle-messaging.ts";
import { bindRivetBindleTopicEntrypoint } from "../../src/rivet-http-topic-runtime.ts";

export const testRivetToken = "local-test-token";
const expiry = Number(process.env.HOBO_TEST_TOPIC_EXPIRY);
if (!Number.isSafeInteger(expiry))
	throw new Error("test operation expiry is missing");
const digest = `sha256:${"d".repeat(64)}`;
export const environmentDigest = digest;
export const bus = createRivetDurableTopicBusActor({
	actorName: "events",
	semanticDigest: digest,
	now: Date.now,
	resolveScope: ({ actorKey }) => ({ tenant: actorKey[0], instance: "orders" }),
	authorize: ({ actorKey, headers }) =>
		actorKey[0] === "tenant-a" && headers.get("authorization") === "test",
	authorizeInstanceScope: ({ actorKey }) => actorKey[0] === "tenant-a",
	verifyIngress: () => true,
});
const applicationKind = process.env.HOBO_TEST_APP_KIND;
if (applicationKind !== "web" && applicationKind !== "ui")
	throw new Error("test application kind must be web or ui");
export const queue = createRivetDurableQueueActor({
	actorName: "jobs",
	queueKey: "jobs",
	semanticDigest: digest,
	allow: ["enqueue"],
	limits: DURABLE_QUEUE_MAX_LIMITS,
	now: Date.now,
	maxInFlight: 2,
	timeoutMs: 5000,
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
	const orders = b.topic().allow("publish");
	const audit = b.topic().allow("publish");
	return {
		orders,
		audit,
		jobs,
		web: b[applicationKind]()
			.with(sessionReplay({ enabled: false }))
			.dependsOn(orders, audit, jobs),
	};
});
const binding = {
	actorName: "events",
	actorKey: ["tenant-a"],
	tenant: "tenant-a",
	instance: "orders",
	semanticDigest: digest,
	limits: RIVET_DURABLE_TOPIC_BUS_LIMITS,
	actorCapabilities: RIVET_DURABLE_TOPIC_BUS_CAPABILITIES,
};
export const composition = createRivetBindleMessagingApplication({
	actorName: "web",
	bus,
	clientOptions: {
		binding,
		metadataGrant: createRivetDurableTopicMetadataGrant(),
		verifyTransport: () => true,
		authorize: () => ({ authorization: "test" }),
		revalidate: () => true,
		fetch: (path, init) =>
			createClient({
				endpoint: process.env.RIVET_ENDPOINT,
				token: testRivetToken,
				disableMetadataLookup: true,
			})
				.events.getOrCreate(["tenant-a"])
				.fetch(path, init),
	},
	verifyScope: () => true,
	authorize: ({ actorKey }) => actorKey[0] === "tenant-a",
	bindle: {
		bindleName: shop.name,
		applicationName: "web",
		resources: shop.resources,
		edges: shop.edges,
		bindings: [
			{ resourceName: "orders", topic: "orders", subscriptions: [] },
			{ resourceName: "audit", topic: "audit", subscriptions: [] },
		],
	},
	operations: [
		{
			topic: "orders",
			operation: durableMessagingOperation(expiry, "topicorders12345"),
		},
		{
			topic: "audit",
			operation: durableMessagingOperation(expiry, "topicaudit123456"),
		},
	],
	hostOptions: (port) => {
		const portMetadataGrant = createDurableMessagingPortMetadataGrant({
			port,
			limits: binding.limits,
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
	queues: [
		{ resourceName: "jobs", queue, transport, maxInFlight: 2, timeoutMs: 5000 },
	],
	now: Date.now,
	verifyQueue: ({ queue: actor, port }) =>
		actor === queue && port === transport,
	application: (topics, queues) => async () => {
		const operation = durableMessagingOperation(expiry, "publishnonce1234");
		const result = await topics.topic("orders").publish({
			operation: {
				id: operation.id,
				expiresAtMs: BigInt(operation.expiresAtMs),
			},
			message: {
				id: "order-1",
				subject: "created",
				payload: new Uint8Array([7]),
				attributes: [],
			},
		});
		const auditOperation = durableMessagingOperation(
			expiry,
			"publishaudit1234",
		);
		const audit = await topics.topic("audit").publish({
			operation: {
				id: auditOperation.id,
				expiresAtMs: BigInt(auditOperation.expiresAtMs),
			},
			message: {
				id: "audit-1",
				subject: "recorded",
				payload: new Uint8Array([8]),
				attributes: [],
			},
		});
		const enqueued = await queues.queue("jobs").enqueue({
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
			queueTag: enqueued.tag,
			tag: result.tag,
			messageId: result.tag === "committed" ? result.val.messageId : null,
			ordersSequence:
				result.tag === "committed" ? String(result.val.sequence) : null,
			auditTag: audit.tag,
			auditMessageId: audit.tag === "committed" ? audit.val.messageId : null,
			auditSequence:
				audit.tag === "committed" ? String(audit.val.sequence) : null,
		});
	},
});
export const application = composition.application;
export const deployed = bindRivetBindleTopicEntrypoint(shop, application);
export const registry = setup({
	use: { web: application.http.actor, events: bus.actor, jobs: queue.actor },
	noWelcome: true,
	startEngine: false,
	token: testRivetToken,
	shutdown: { gracePeriodMs: 2000 },
});
