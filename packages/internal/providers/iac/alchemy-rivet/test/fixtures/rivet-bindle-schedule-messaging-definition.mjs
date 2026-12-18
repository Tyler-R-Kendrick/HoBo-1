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
	createRivetJobActor,
	createRivetSchedulerActor,
	RIVET_DURABLE_TOPIC_BUS_CAPABILITIES,
	RIVET_DURABLE_TOPIC_BUS_LIMITS,
} from "@hobo/runtime-rivet";
import { setup } from "rivetkit";
import { createClient } from "rivetkit/client";
import { bindle } from "../../../../../core/bindles/src/bindle.ts";
import { sessionReplay } from "../../../../../core/bindles/src/session-replay.ts";
import { createRivetBindleMessagingApplication } from "../../src/rivet-bindle-messaging.ts";
import { verifyRivetExternalEnvironment } from "../../src/rivet-external-environment.ts";
import { bindRivetBindleTopicEntrypoint } from "../../src/rivet-http-topic-runtime.ts";

export const testRivetToken = "local-test-token";
const expiry = Number(process.env.HOBO_TEST_TOPIC_EXPIRY);
if (!Number.isSafeInteger(expiry))
	throw new Error("test operation expiry is missing");
const digest = `sha256:${"d".repeat(64)}`;
const calendarHour = (new Date().getUTCHours() + 12) % 24;
const includeExternal = process.env.HOBO_TEST_EXTERNAL === "1";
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
export const worker = createRivetJobActor({
	actorName: "worker",
	semanticDigest: digest,
	maxAttempts: 4,
	maxInFlight: 2,
	authorize: ({ actorKey }) => actorKey[0] === "tenant-a",
	verifyRun: () => true,
	run: (_context, input) => {
		if (
			input.attemptId !== "attempt_1234567890123456" ||
			input.payload[0] !== 7
		)
			throw new Error("incorrect job delivery");
		process.stdout.write("rivet-bindle-job-executed\n");
	},
});
export const clock = createRivetSchedulerActor({
	actorName: "clock",
	semanticDigest: digest,
	maxSchedules: 4,
	maxInFlight: 2,
	authorize: ({ actorKey }) => actorKey[0] === "tenant-a",
	verifyFire: () => true,
	onFire: (_context, id, fire) => {
		if (fire.name !== `hobo:${id}`)
			throw new Error("incorrect scheduled delivery");
		if (id === "nightly") process.stdout.write("rivet-bindle-schedule-fired\n");
	},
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
	const clock = b.schedule();
	const worker = b
		.job()
		.with(sessionReplay({ enabled: false }))
		.allow("submit");
	const catalog = includeExternal
		? b.external({ endpoints: { api: "https://catalog.example/v1" } })
		: undefined;
	const web = b[applicationKind]().with(sessionReplay({ enabled: false }));
	const shared = {
		orders,
		jobs,
		worker,
		clock,
		web: catalog
			? web.dependsOn(orders, jobs, worker, clock, catalog)
			: web.dependsOn(orders, jobs, worker, clock),
	};
	return catalog ? { ...shared, catalog } : shared;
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
		bindings: [{ resourceName: "orders", topic: "orders", subscriptions: [] }],
	},
	operations: [
		{
			topic: "orders",
			operation: durableMessagingOperation(expiry, "topicorders12345"),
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
	jobs: [
		{
			resourceName: "worker",
			job: worker,
			transport: {
				submit: (input) => {
					queueClient ??= createClient({
						endpoint: process.env.RIVET_ENDPOINT,
						token: testRivetToken,
						disableMetadataLookup: true,
					});
					return queueClient.worker
						.getOrCreate(["tenant-a", "worker"])
						.submit(input);
				},
			},
			maxInFlight: 2,
			timeoutMs: 5000,
		},
	],
	verifyJob: ({ job }) => job === worker,
	schedules: [
		{
			resourceName: "clock",
			scheduler: clock,
			transport: {
				every: (input) => {
					queueClient ??= createClient({
						endpoint: process.env.RIVET_ENDPOINT,
						token: testRivetToken,
						disableMetadataLookup: true,
					});
					return queueClient.clock
						.getOrCreate(["tenant-a", "clock"])
						.every(input);
				},
				cron: (input) => {
					queueClient ??= createClient({
						endpoint: process.env.RIVET_ENDPOINT,
						token: testRivetToken,
						disableMetadataLookup: true,
					});
					return queueClient.clock
						.getOrCreate(["tenant-a", "clock"])
						.cron(input);
				},
			},
			maxInFlight: 2,
			timeoutMs: 5000,
		},
	],
	verifySchedule: ({ scheduler }) => scheduler === clock,
	verifyExternal: (claim) => verifyRivetExternalEnvironment(claim, process.env),
	now: Date.now,
	verifyQueue: ({ queue: actor, port }) =>
		actor === queue && port === transport,
	application:
		(topics, queues, _documents, _kv, _buckets, jobs, schedules, externals) =>
		async () => {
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
			const submitted = await jobs.job("worker").submit({
				attemptId: "attempt_1234567890123456",
				payload: new Uint8Array([7]),
			});
			const scheduled = await schedules
				.scheduler("clock")
				.every({ scheduleId: "nightly", everyMs: 5000n });
			const cron = await schedules
				.scheduler("clock")
				.cron({ scheduleId: "daily", expr: "0 3 * * *" });
			const stepped = await schedules
				.scheduler("clock")
				.cron({ scheduleId: "stepped", expr: `0 ${calendarHour} * * */2` });
			const response = {
				cronTag: cron.tag,
				steppedTag: stepped.tag,
				scheduleTag: scheduled.tag,
				jobTag: submitted.tag,
				queueTag: enqueued.tag,
				tag: result.tag,
				messageId: result.tag === "committed" ? result.val.messageId : null,
			};
			if (includeExternal) response.external = externals.external("catalog");
			return Response.json(response);
		},
});
export const application = composition.application;
export const deployed = bindRivetBindleTopicEntrypoint(shop, application);
export const registry = setup({
	use: {
		web: application.http.actor,
		events: bus.actor,
		jobs: queue.actor,
		worker: worker.actor,
		clock: clock.actor,
	},
	noWelcome: true,
	startEngine: false,
	token: testRivetToken,
	shutdown: { gracePeriodMs: 2000 },
});
