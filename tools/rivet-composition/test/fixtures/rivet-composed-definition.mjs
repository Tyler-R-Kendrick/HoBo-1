import { createHash } from "node:crypto";
import { bindle, sessionReplay } from "@hobo/bindles";
import {
	DURABLE_QUEUE_MAX_LIMITS,
	durableMessagingOperation,
} from "@hobo/core";
import {
	encodeRecordKey,
	parseCanonicalRecord,
	parseDatasetSchema,
	upsertMutation,
} from "@hobo/data-core";
import { createRivetBindleMessagingApplication } from "@hobo/iac-alchemy-rivet/bindle-messaging";
import { createRivetBucketRecordBinding } from "@hobo/iac-alchemy-rivet/bucket-record";
import { createRivetDocumentRecordBinding } from "@hobo/iac-alchemy-rivet/http-document";
import { bindRivetBindleTopicEntrypoint } from "@hobo/iac-alchemy-rivet/http-topic-bus/runtime";
import { createRivetAsyncKvActor } from "@hobo/iac-alchemy-rivet/kv/runtime";
import { createRivetKvRecordBinding } from "@hobo/iac-alchemy-rivet/kv-record";
import {
	createDurableMessagingLifecycle,
	createDurableMessagingLimitsGrant,
	createDurableMessagingPortMetadataGrant,
} from "@hobo/runtime-core/durable-messaging-host";
import {
	createRivetDocumentActor,
	createRivetDurableQueueActor,
	createRivetDurableTopicBusActor,
	createRivetDurableTopicMetadataGrant,
	RIVET_DURABLE_TOPIC_BUS_CAPABILITIES,
	RIVET_DURABLE_TOPIC_BUS_LIMITS,
} from "@hobo/runtime-rivet";
import { setup } from "rivetkit";
import { createClient } from "rivetkit/client";

export const testRivetToken = "local-test-token";
const expiry = Number(process.env.HOBO_TEST_TOPIC_EXPIRY);
if (!Number.isSafeInteger(expiry))
	throw new Error("test operation expiry is missing");
const digest = `sha256:${"d".repeat(64)}`;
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
const includeQueue = process.env.HOBO_TEST_QUEUE === "yes";
const includeTopic = process.env.HOBO_TEST_TOPIC === "yes";
const includeKv = process.env.HOBO_TEST_KV === "yes";
const includeBucket = process.env.HOBO_TEST_BUCKET === "yes";
const includeData = process.env.HOBO_TEST_DATA !== "no";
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
		namespace: process.env.HOBO_TEST_NAMESPACE ?? "default",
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
	const documents = b.data().allow("read", "write");
	const settings = b.kv().allow("get", "set");
	const assets = b.bucket().allow("read", "write");
	const resources = {};
	if (includeTopic) resources.orders = orders;
	if (includeQueue) resources.jobs = jobs;
	if (includeData) resources.documents = documents;
	if (includeKv) resources.settings = settings;
	if (includeBucket) resources.assets = assets;
	resources.web = b[applicationKind]()
		.with(sessionReplay({ enabled: false }))
		.dependsOn(
			...(includeTopic ? [orders] : []),
			...(includeQueue ? [jobs] : []),
			...(includeData ? [documents] : []),
			...(includeKv ? [settings] : []),
			...(includeBucket ? [assets] : []),
		);
	return resources;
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
export const document = createRivetDocumentActor({
	actorName: "documents",
	semanticDigest: digest,
	maxInFlight: 2,
	timeoutMs: 5000,
	authorize: ({ actorKey }) => actorKey[0] === "tenant-a",
});
export const kvActor = createRivetAsyncKvActor({
	actorName: "settings-actor",
	semanticDigest: digest,
	verifyIngress: ({ actorKey }) => actorKey[0] === "tenant-a",
	authorize: ({ actorKey }) => actorKey[0] === "tenant-a",
});
export const bucketActor = createRivetAsyncKvActor({
	actorName: "assets-actor",
	semanticDigest: digest,
	verifyIngress: ({ actorKey }) => actorKey[0] === "tenant-a",
	authorize: ({ actorKey }) => actorKey[0] === "tenant-a",
});
const documentHandle = () => {
	queueClient ??= createClient({
		endpoint: process.env.RIVET_ENDPOINT,
		token: testRivetToken,
		namespace: process.env.HOBO_TEST_NAMESPACE ?? "default",
		disableMetadataLookup: true,
	});
	return queueClient.documents.getOrCreate(["tenant-a", "documents"]);
};
const documentTransport = {
	get: (key) => documentHandle().get(key),
	insert: (key, value) => documentHandle().insert(key, value),
	transact: (changes) => documentHandle().transact(changes),
};
export const schema = parseDatasetSchema({
	name: "inventory",
	version: 1,
	fields: [{ name: "id", type: "string", nullable: false }],
	keyFields: ["id"],
	open: false,
});
const record = parseCanonicalRecord(schema, { id: "order-1" });
const key = encodeRecordKey(schema, record);
const documentBinding = includeData
	? createRivetDocumentRecordBinding({
			actorName: "web",
			document,
			graph: {
				bindleName: shop.name,
				applicationName: "web",
				resources: shop.resources,
				edges: shop.edges,
			},
			client: {
				actorName: "documents",
				actorId: "doc-1",
				actorKey: ["tenant-a", "documents"],
				semanticDigest: document.semanticDigest,
				transport: documentTransport,
				maxInFlight: 2,
				timeoutMs: 5000,
				verify: (claim) => claim.transport === documentTransport,
			},
			verifyScope: (claim) =>
				claim.document === document &&
				claim.client.transport === documentTransport,
			authorizeRecord: ({ request }) =>
				request.dataset === "inventory" &&
				request.keys.every((item) => item.tenant === "tenant-a"),
		})
	: undefined;
const kvTransport = {
	actorName: kvActor.actorName,
	actorId: "settings-id",
	actorKey: ["tenant-a", "settings"],
	semanticDigest: kvActor.semanticDigest,
	verifyTransport: () => true,
	fetch: (path, init) => {
		queueClient ??= createClient({
			endpoint: process.env.RIVET_ENDPOINT,
			token: testRivetToken,
			namespace: process.env.HOBO_TEST_NAMESPACE ?? "default",
			disableMetadataLookup: true,
		});
		return queueClient["settings-actor"]
			.getOrCreate(["tenant-a", "settings"])
			.fetch(path, init);
	},
};
export const kvBinding = includeKv
	? createRivetKvRecordBinding({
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
			verifyScope: (claim) =>
				claim.storage === kvActor &&
				claim.transport.fetch === kvTransport.fetch,
			verifyKv: () => true,
		})
	: undefined;
const bucketTransport = {
	actorName: bucketActor.actorName,
	actorId: "assets-id",
	actorKey: ["tenant-a", "assets"],
	semanticDigest: bucketActor.semanticDigest,
	verifyTransport: () => true,
	fetch: (path, init) => {
		queueClient ??= createClient({
			endpoint: process.env.RIVET_ENDPOINT,
			token: testRivetToken,
			namespace: process.env.HOBO_TEST_NAMESPACE ?? "default",
			disableMetadataLookup: true,
		});
		return queueClient["assets-actor"]
			.getOrCreate(["tenant-a", "assets"])
			.fetch(path, init);
	},
};
export const bucketBinding = includeBucket
	? createRivetBucketRecordBinding({
			actorName: "web",
			resourceName: "assets",
			graph: {
				bindleName: shop.name,
				applicationName: "web",
				resources: shop.resources,
				edges: shop.edges,
			},
			storage: bucketActor,
			transport: bucketTransport,
			maxInFlight: 2,
			timeoutMs: 5000,
			verifyScope: (claim) =>
				claim.storage === bucketActor &&
				claim.transport.fetch === bucketTransport.fetch,
			verifyBucket: () => true,
		})
	: undefined;
export function compose(runComponent) {
	const composition = createRivetBindleMessagingApplication({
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
					namespace: process.env.HOBO_TEST_NAMESPACE ?? "default",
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
			bindings: includeTopic
				? [{ resourceName: "orders", topic: "orders", subscriptions: [] }]
				: [],
		},
		operations: includeTopic
			? [
					{
						topic: "orders",
						operation: durableMessagingOperation(expiry, "topicorders12345"),
					},
				]
			: [],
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
		documents: documentBinding ? [documentBinding] : [],
		kv: kvBinding ? [kvBinding] : [],
		buckets: bucketBinding ? [bucketBinding] : [],
		queues: includeQueue
			? [
					{
						resourceName: "jobs",
						queue,
						transport,
						maxInFlight: 2,
						timeoutMs: 5000,
					},
				]
			: [],
		now: Date.now,
		verifyQueue: ({ queue: actor, port }) =>
			actor === queue && port === transport,
		application: (topics, queues, documents, kv, buckets) => async () => {
			let storedId = "not-configured";
			if (includeData) {
				await documents.document("documents").write({
					dataset: "inventory",
					mutations: [upsertMutation("tenant-a", key, record)],
				});
				const stored = await documents
					.document("documents")
					.read({ dataset: "inventory", tenant: "tenant-a", key });
				storedId = stored?.id;
			}
			let topicTag = "not-configured";
			let messageId = null;
			if (includeTopic) {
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
				topicTag = result.tag;
				messageId = result.tag === "committed" ? result.val.messageId : null;
			}
			let queueTag = "not-configured";
			let kvValue = "not-configured";
			let bucketValue = "not-configured";
			let componentValue = "not-configured";
			if (runComponent) {
				if (!includeKv || !includeBucket || !includeQueue || !includeTopic)
					throw new Error("component bindings missing");
				componentValue = await runComponent({ kv, buckets, queues, topics });
			}
			if (includeBucket) {
				const store = buckets.wit("assets");
				const body = new TextEncoder().encode("picture");
				const written = await store.write({
					name: "logo",
					contentType: "text/plain",
					size: BigInt(body.length),
					body,
					digest: `sha256:${createHash("sha256").update(body).digest("hex")}`,
				});
				const read = await store.read("logo");
				if (written.tag !== "ok" || read.tag !== "ok" || !read.val)
					throw new Error("bucket operation failed");
				bucketValue = new TextDecoder().decode(read.val.body);
			}
			if (includeKv) {
				const store = kv.wit("settings");
				const written = await store.set(
					"greeting",
					new TextEncoder().encode("hello"),
				);
				const read = await store.get("greeting");
				if (written.tag !== "ok" || read.tag !== "ok" || !read.val)
					throw new Error("KV operation failed");
				kvValue = new TextDecoder().decode(read.val);
			}
			if (includeQueue) {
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
				queueTag = enqueued.tag;
			}
			return Response.json({
				record: storedId,
				kvValue,
				bucketValue,
				componentValue,
				queueTag,
				tag: topicTag,
				messageId,
			});
		},
	});
	const application = composition.application;
	const deployed = bindRivetBindleTopicEntrypoint(shop, application);
	const actors = { web: application.http.actor, events: bus.actor };
	if (includeQueue) actors.jobs = queue.actor;
	if (includeData) actors.documents = document.actor;
	if (includeKv) actors[kvActor.actorName] = kvActor.actor;
	if (includeBucket) actors[bucketActor.actorName] = bucketActor.actor;
	const registry = setup({
		use: actors,
		noWelcome: true,
		startEngine: false,
		token: testRivetToken,
		namespace: process.env.HOBO_TEST_NAMESPACE ?? "default",
		shutdown: { gracePeriodMs: 2000 },
	});

	return { application, composition, deployed, registry };
}
