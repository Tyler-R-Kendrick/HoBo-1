import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DURABLE_QUEUE_MAX_LIMITS } from "@hobo/core";
import {
	createAtomicDocumentEngine,
	encodeRecordKey,
	parseCanonicalRecord,
	parseDatasetSchema,
	upsertMutation,
} from "@hobo/data-core";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy";
import { createAtomicDurableQueue } from "@hobo/runtime-core/atomic-durable-queue";
import { createDurableQueueWitHost } from "@hobo/runtime-core/durable-queue-host";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import type { Miniflare } from "miniflare";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import { testStack } from "../../../../testing/conformance/test/stack-fixture.js";
import { cloudflareBindleMappers } from "../src/cloudflare.js";
import { createCloudflareD1DocumentExecutor } from "../src/cloudflare-d1-document.js";
import { cloudflareD1DocumentMapper } from "../src/cloudflare-d1-document-mapper.js";
import {
	createCloudflareD1QueueScope,
	createCloudflareD1QueueStore,
	createCloudflareD1QueueWorkerHost,
} from "../src/cloudflare-d1-queue.js";
import {
	cloudflareD1DurableQueueMapper,
	withCloudflareD1DurableQueue,
} from "../src/cloudflare-d1-queue-mapper.js";
import { cloudflareD1TopicBusMapper } from "../src/cloudflare-d1-topic-bus.js";
import {
	bindleCloudflareWorker,
	cloudflareBindings,
} from "../src/cloudflare-runtime.js";
import { application as composedApplication } from "./fixtures/cloudflare-d1-worker-composition.js";
import { application as workerApplication } from "./fixtures/cloudflare-d1-worker-queue-app.js";
import { bundleWorker } from "./worker-bundle.js";
import { createWorkerd } from "./workerd.js";

function queueApp() {
	return bindle("shop", (b) => ({
		jobs: b.queue().allow("enqueue", "dequeue"),
	}));
}

async function mappedQueue() {
	const app = withCloudflareD1DurableQueue(queueApp(), { jobs: true });
	const mapping = mapBindleToAlchemy(
		app,
		{ queue: cloudflareD1DurableQueueMapper() },
		{
			assessRequirements: () => ({ status: "supported" as const }),
		},
	);
	return Effect.runPromise(
		Effect.provideService(mapping, StackContext, {
			name: "shop",
			stage: "test",
			resources: {},
			bindings: {},
			actions: {},
		}) as Effect.Effect<import("@hobo/iac-alchemy").AlchemyBindleMapping>,
	);
}

it("maps an explicit durable queue to an Alchemy D1 database without read replicas", async () => {
	const result = await mappedQueue();
	expect(result.primary.jobs).toMatchObject({
		Type: "Cloudflare.D1Database",
		Props: { readReplication: { mode: "disabled" } },
	});
	expect(result.resources).toHaveLength(1);
	expect(() =>
		mapBindleToAlchemy(
			queueApp(),
			{ queue: cloudflareD1DurableQueueMapper() },
			{
				assessRequirements: () => ({ status: "supported" as const }),
			},
		),
	).toThrow("explicit bounded runtime choice");
});

it("uses D1 atomic revisions to isolate queues and reject competing writes", async () => {
	const simulator = createWorkerd({
		compatibilityDate: "2026-01-01",
		modules: true,
		script: "export default { fetch() { return new Response('ok'); } }",
		d1Databases: { DB: "queues" },
	});
	try {
		const database = await simulator.getD1Database("DB");
		const first = createCloudflareD1QueueStore({ database, queueKey: "one" });
		const other = createCloudflareD1QueueStore({ database, queueKey: "two" });
		expect(await first.load()).toEqual({ status: "missing" });
		const outcomes = await Promise.all([
			first.compareAndSwap(0, new Uint8Array([0, 255, 7])),
			first.compareAndSwap(0, new Uint8Array([3])),
		]);
		expect(outcomes.map((outcome) => outcome.status).sort()).toEqual([
			"committed",
			"unknown",
		]);
		expect(await other.load()).toEqual({ status: "missing" });
		const saved = await first.load();
		expect(saved.status).toBe("available");
		if (saved.status !== "available") throw new Error("missing queue state");
		expect(saved.revision).toBe(1);
		expect([[0, 255, 7], [3]]).toContainEqual(Array.from(saved.bytes));
		expect(await first.compareAndSwap(1, new Uint8Array([9]))).toEqual({
			status: "committed",
		});
		expect(await first.load()).toEqual({
			status: "available",
			revision: 2,
			bytes: new Uint8Array([9]),
		});
	} finally {
		await simulator.dispose();
	}
});

it("does not treat a failed D1 response as an empty or committed result", async () => {
	const store = createCloudflareD1QueueStore({
		queueKey: "jobs",
		database: {
			prepare: () => ({
				bind: () => ({ all: async () => ({ success: false, results: [] }) }),
			}),
		},
	});
	expect(await store.load()).toEqual({ status: "unavailable" });
	expect(await store.compareAndSwap(0, new Uint8Array([1]))).toEqual({
		status: "unknown",
	});
});

it("scopes each declared queue independently in a multi-queue Bindle", async () => {
	const simulator = createWorkerd({
		compatibilityDate: "2026-01-01",
		modules: true,
		script: "export default { fetch() { return new Response('ok'); } }",
		d1Databases: { DB: "queues" },
	});
	try {
		const database = await simulator.getD1Database("DB");
		const graph = {
			bindleName: "shop",
			applicationName: "web",
			resources: {
				web: {
					name: "web",
					kind: "application",
					declaredAllow: [],
					dependsOn: ["queue", "queue"],
				},
				orders: {
					name: "orders",
					kind: "queue",
					declaredAllow: ["enqueue"],
					dependsOn: [],
				},
				emails: {
					name: "emails",
					kind: "queue",
					declaredAllow: ["dequeue"],
					dependsOn: [],
				},
			},
			edges: [
				{ from: "web", to: "orders" },
				{ from: "web", to: "emails" },
			],
		};
		const make = (resourceName: string) =>
			createCloudflareD1QueueScope({
				graph,
				resourceName,
				database,
				queueKey: resourceName,
				limits: DURABLE_QUEUE_MAX_LIMITS,
				maxInFlight: 2,
				timeoutMs: 5000,
				now: () => 1000,
				verify: (claim) =>
					claim.database === database &&
					claim.queueKey === resourceName &&
					claim.grant.resourceName === resourceName,
			});
		expect(() =>
			createCloudflareD1QueueScope({
				graph,
				resourceName: "orders",
				database,
				queueKey: "orders",
				limits: DURABLE_QUEUE_MAX_LIMITS,
				maxInFlight: 2,
				timeoutMs: 5000,
				now: () => 1000,
				verify: new Proxy(() => true, {}),
			}),
		).toThrow("invalid_verifier");
		const orders = make("orders");
		const emails = make("emails");
		expect((await orders.queue.limits()).tag).toBe("available");
		expect((await emails.queue.limits()).tag).toBe("available");
		expect(
			(
				await orders.queue.enqueue({
					operation: { id: "v1.10000.abcdefghijklmn01", expiresAtMs: 10000n },
					message: {
						idempotencyKey: "job",
						body: new Uint8Array([1]),
						attributes: [],
					},
				})
			).tag,
		).toBe("committed");
		expect(
			await emails.queue.dequeue({
				operation: { id: "v1.10000.abcdefghijklmn02", expiresAtMs: 10000n },
				maxMessages: 1,
				visibilityTimeoutMs: 10n,
			}),
		).toMatchObject({ tag: "committed", val: [] });
		orders.revoke();
		expect((await orders.queue.limits()).tag).toBe("unavailable");
		expect((await emails.queue.limits()).tag).toBe("available");
		emails.revoke();
		expect(() => make("unknown")).toThrow("invalid_binding");
	} finally {
		await simulator.dispose();
	}
});

it("binds mapped D1 queues to a request-scoped Worker application", async () => {
	let retained:
		| ReturnType<ReturnType<typeof cloudflareBindings>["queue"]>
		| undefined;
	const app = bindle("shop", (b) => {
		const orders = b.queue().allow("enqueue");
		const emails = b.queue().allow("dequeue");
		return {
			orders,
			emails,
			web: b
				.web((context) => async () => {
					const bindings = cloudflareBindings(context);
					retained = bindings.queue("orders");
					const sent = await retained.enqueue({
						operation: { id: "v1.10000.abcdefghijklmn01", expiresAtMs: 10000n },
						message: {
							idempotencyKey: "order",
							body: new Uint8Array([1]),
							attributes: [],
						},
					});
					const received = await bindings.queue("emails").dequeue({
						operation: { id: "v1.10000.abcdefghijklmn02", expiresAtMs: 10000n },
						maxMessages: 1,
						visibilityTimeoutMs: 10n,
					});
					return Response.json({
						sent: sent.tag,
						received: received.tag,
						count: received.tag === "committed" ? received.val.length : -1,
					});
				})
				.with(sessionReplay({ enabled: false }))
				.dependsOn(orders, emails),
		};
	});
	const selected = withCloudflareD1DurableQueue(app, {
		orders: true,
		emails: true,
	});
	expect(() => bindleCloudflareWorker(selected, "web")).toThrow(
		"explicit queue host",
	);
	const simulator = createWorkerd({
		compatibilityDate: "2026-01-01",
		modules: true,
		script: "export default { fetch() { return new Response('ok'); } }",
		d1Databases: { ORDERS: "orders", EMAILS: "emails" },
	});
	try {
		const orders = await simulator.getD1Database("ORDERS");
		const emails = await simulator.getD1Database("EMAILS");
		const environment = { HOBO_RESOURCE_0: emails, HOBO_RESOURCE_1: orders };
		let swapOnDisclosure = false;
		const host = createCloudflareD1QueueWorkerHost({
			queueKey: ({ resourceName }) => resourceName,
			limits: DURABLE_QUEUE_MAX_LIMITS,
			maxInFlight: 2,
			timeoutMs: 5000,
			now: () => 1000,
			verify: (claim) => {
				if (
					swapOnDisclosure &&
					claim.grant.resourceName === "orders" &&
					claim.request.phase === "disclose"
				)
					environment.HOBO_RESOURCE_1 = emails;
				return (
					claim.database ===
					(claim.grant.resourceName === "orders" ? orders : emails)
				);
			},
		});
		const worker = bindleCloudflareWorker(selected, "web", host);
		const response = await worker.fetch(
			new Request("https://app.test"),
			environment,
		);
		expect(await response.json()).toEqual({
			sent: "committed",
			received: "committed",
			count: 0,
		});
		expect(retained).toBeDefined();
		expect((await retained?.limits())?.tag).toBe("unavailable");
		swapOnDisclosure = true;
		const changed = await worker.fetch(
			new Request("https://app.test"),
			environment,
		);
		expect(await changed.json()).toEqual({
			sent: "unknown",
			received: "committed",
			count: 0,
		});
		await expect(
			worker.fetch(new Request("https://app.test"), {
				HOBO_RESOURCE_0: emails,
				HOBO_RESOURCE_1: emails,
			}),
		).rejects.toThrow("binding_changed");
	} finally {
		await simulator.dispose();
	}
}, 120_000);

it("shares queue capacity across request scopes after a timed out D1 operation", async () => {
	let calls = 0;
	const database = {
		prepare() {
			return {
				bind() {
					return {
						all() {
							calls++;
							return new Promise<never>(() => {});
						},
					};
				},
			};
		},
	};
	const host = createCloudflareD1QueueWorkerHost({
		queueKey: ({ resourceName }) => resourceName,
		limits: DURABLE_QUEUE_MAX_LIMITS,
		maxInFlight: 1,
		timeoutMs: 50,
		now: () => 1000,
		verify: () => true,
	});
	const input = {
		database,
		bindleName: "shop",
		applicationName: "web",
		resourceName: "orders",
		allow: ["enqueue"],
		current: () => true,
	};
	const first = host.createQueueScope(input);
	const enqueue = (id: string) => ({
		operation: { id, expiresAtMs: 10000n },
		message: { idempotencyKey: id, body: new Uint8Array([1]), attributes: [] },
	});
	expect(
		(await first.queue.enqueue(enqueue("v1.10000.abcdefghijklmn01"))).tag,
	).toBe("unknown");
	first.revoke();
	const second = host.createQueueScope(input);
	expect(
		(await second.queue.enqueue(enqueue("v1.10000.abcdefghijklmn02"))).tag,
	).toBe("unknown");
	expect(calls).toBe(1);
	second.revoke();
});

it("routes each queue to its mapped D1 database and rejects a swapped binding", async () => {
	const app = bindle("shop", (b) => ({
		orders: b.queue().allow("enqueue", "dequeue"),
		emails: b.queue().allow("enqueue", "dequeue"),
	}));
	const mapping = mapBindleToAlchemy(
		withCloudflareD1DurableQueue(app, { orders: true, emails: true }),
		{ queue: cloudflareD1DurableQueueMapper() },
		{ assessRequirements: () => ({ status: "supported" as const }) },
	);
	const mapped = await Effect.runPromise(
		Effect.provideService(mapping, StackContext, {
			name: "shop",
			stage: "test",
			resources: {},
			bindings: {},
			actions: {},
		}) as Effect.Effect<import("@hobo/iac-alchemy").AlchemyBindleMapping>,
	);
	const ordersResource = mapped.primary.orders;
	const emailsResource = mapped.primary.emails;
	expect(ordersResource).toMatchObject({
		Type: "Cloudflare.D1Database",
		Props: { readReplication: { mode: "disabled" } },
	});
	expect(emailsResource).toMatchObject({
		Type: "Cloudflare.D1Database",
		Props: { readReplication: { mode: "disabled" } },
	});
	if (!ordersResource?.FQN || !emailsResource?.FQN)
		throw new Error("mapped databases missing");
	expect(ordersResource.FQN).not.toBe(emailsResource.FQN);
	const simulator = createWorkerd({
		compatibilityDate: "2026-01-01",
		modules: true,
		script: "export default { fetch() { return new Response('ok'); } }",
		d1Databases: { ORDERS: ordersResource.FQN, EMAILS: emailsResource.FQN },
	});
	try {
		const ordersDb = await simulator.getD1Database("ORDERS");
		const emailsDb = await simulator.getD1Database("EMAILS");
		const graph = {
			bindleName: "shop",
			applicationName: "web",
			resources: {
				web: {
					name: "web",
					kind: "application",
					declaredAllow: [],
					dependsOn: ["queue", "queue"],
				},
				orders: {
					name: "orders",
					kind: "queue",
					declaredAllow: ["enqueue", "dequeue"],
					dependsOn: [],
				},
				emails: {
					name: "emails",
					kind: "queue",
					declaredAllow: ["enqueue", "dequeue"],
					dependsOn: [],
				},
			},
			edges: [
				{ from: "web", to: "orders" },
				{ from: "web", to: "emails" },
			],
		};
		const make = (
			resourceName: "orders" | "emails",
			database: typeof ordersDb,
		) =>
			createCloudflareD1QueueScope({
				graph,
				resourceName,
				database,
				queueKey: "shared-key",
				limits: DURABLE_QUEUE_MAX_LIMITS,
				maxInFlight: 2,
				timeoutMs: 5000,
				now: () => 1000,
				verify: (claim) =>
					claim.database ===
						(resourceName === "orders" ? ordersDb : emailsDb) &&
					claim.queueKey === "shared-key" &&
					claim.grant.resourceName === resourceName,
			});
		const orders = make("orders", ordersDb);
		const emails = make("emails", emailsDb);
		const swapped = make("orders", emailsDb);
		const message = {
			idempotencyKey: "order",
			body: new Uint8Array([1, 2]),
			attributes: [],
		};
		expect(
			(
				await swapped.queue.enqueue({
					operation: { id: "v1.10000.abcdefghijklmn01", expiresAtMs: 10000n },
					message,
				})
			).tag,
		).toBe("unknown");
		expect(
			(
				await orders.queue.enqueue({
					operation: { id: "v1.10000.abcdefghijklmn01", expiresAtMs: 10000n },
					message,
				})
			).tag,
		).toBe("committed");
		expect(
			await emails.queue.dequeue({
				operation: { id: "v1.10000.abcdefghijklmn02", expiresAtMs: 10000n },
				maxMessages: 1,
				visibilityTimeoutMs: 10n,
			}),
		).toMatchObject({ tag: "committed", val: [] });
		expect(
			await orders.queue.dequeue({
				operation: { id: "v1.10000.abcdefghijklmn02", expiresAtMs: 10000n },
				maxMessages: 1,
				visibilityTimeoutMs: 10n,
			}),
		).toMatchObject({
			tag: "committed",
			val: [{ body: new Uint8Array([1, 2]) }],
		});
		orders.revoke();
		emails.revoke();
		swapped.revoke();
	} finally {
		await simulator.dispose();
	}
}, 120_000);

it("routes one Worker across its mapped queue, topic bus and document databases", async () => {
	const directory = await mkdtemp(join(tmpdir(), "hobo-d1-composed-worker-"));
	let simulator: Miniflare | undefined;
	try {
		const main = fileURLToPath(
			new URL(
				"./fixtures/cloudflare-d1-worker-composition.ts",
				import.meta.url,
			),
		);
		const mapped = await Effect.runPromise(
			mapBindleToAlchemy(
				composedApplication,
				{
					...cloudflareBindleMappers({
						workerModules: { web: main },
						sourceFence: {
							sourceDigest: `sha256:${"a".repeat(64)}`,
							environmentDigest: `sha256:${"b".repeat(64)}`,
							proofRef: "test:worker-composition",
							verify: () => true,
						},
					}),
					queue: cloudflareD1DurableQueueMapper(),
					topic: cloudflareD1TopicBusMapper(["dead", "orders"]),
					data: cloudflareD1DocumentMapper(),
				},
				{ assessRequirements: () => ({ status: "supported" as const }) },
			).pipe(
				Effect.provideService(StackContext, testStack("shop")),
			) as Effect.Effect<import("@hobo/iac-alchemy").AlchemyBindleMapping>,
		);
		const topic = mapped.primary.dead,
			queue = mapped.primary.jobs,
			document = mapped.primary.records;
		expect(mapped.primary.orders).toBe(topic);
		expect(mapped.resources).toHaveLength(4);
		if (!topic?.FQN || !queue?.FQN || !document?.FQN)
			throw new Error("mapped databases missing");
		expect(new Set([topic.FQN, queue.FQN, document.FQN]).size).toBe(3);
		expect(mapped.primary.web).toMatchObject({
			Props: {
				env: {
					HOBO_RESOURCE_0: topic,
					HOBO_RESOURCE_1: queue,
					HOBO_RESOURCE_3: document,
				},
			},
		});
		await bundleWorker(main, directory, "main.js");
		simulator = createWorkerd({
			compatibilityDate: "2026-01-01",
			compatibilityFlags: ["nodejs_compat"],
			modules: true,
			script: await readFile(join(directory, "main.js"), "utf8"),
			d1Databases: {
				HOBO_RESOURCE_0: topic.FQN,
				HOBO_RESOURCE_1: queue.FQN,
				HOBO_RESOURCE_3: document.FQN,
			},
		});
		const documentDb = await simulator.getD1Database("HOBO_RESOURCE_3");
		const executor = createCloudflareD1DocumentExecutor({
			database: documentDb,
			maxInFlight: 2,
			timeoutMs: 5000,
			verify: () => true,
		});
		await executor.initialize();
		const engine = createAtomicDocumentEngine(executor);
		const schema = parseDatasetSchema({
			name: "orders",
			version: 1,
			fields: [{ name: "id", type: "string", nullable: false }],
			keyFields: ["id"],
			open: false,
		});
		const record = parseCanonicalRecord(schema, { id: "one" });
		await engine.datasets.ensureDataset(schema);
		await engine.records.write({
			dataset: "orders",
			mutations: [
				upsertMutation("tenant-a", encodeRecordKey(schema, record), record),
			],
		});
		expect(
			await (await simulator.dispatchFetch("http://test/")).json(),
		).toEqual({ record, queued: "committed", published: "committed" });
		for (const [binding, expected] of [
			["HOBO_RESOURCE_0", "topics"],
			["HOBO_RESOURCE_1", "jobs"],
		] as const) {
			const db = await simulator.getD1Database(binding);
			const rows = await db
				.prepare("SELECT queue_key FROM hobo_atomic_queue_state")
				.all();
			expect(rows.results).toEqual([{ queue_key: expected }]);
		}
	} finally {
		await simulator?.dispose();
		await rm(directory, { recursive: true, force: true });
	}
}, 120_000);

it("maps and runs a HoBo Worker with its Alchemy D1 queue binding in workerd", async () => {
	const directory = await mkdtemp(join(tmpdir(), "hobo-d1-bound-worker-"));
	let simulator: Miniflare | undefined;
	try {
		const main = fileURLToPath(
			new URL("./fixtures/cloudflare-d1-worker-queue-app.ts", import.meta.url),
		);
		const mapped = await Effect.runPromise(
			mapBindleToAlchemy(
				workerApplication,
				{
					...cloudflareBindleMappers({
						workerModules: { web: main },
						sourceFence: {
							sourceDigest: `sha256:${"a".repeat(64)}`,
							environmentDigest: `sha256:${"b".repeat(64)}`,
							proofRef: "test:worker-queue",
							verify: () => true,
						},
					}),
					queue: cloudflareD1DurableQueueMapper(),
				},
				{ assessRequirements: () => ({ status: "supported" as const }) },
			).pipe(
				Effect.provideService(StackContext, testStack("shop")),
			) as Effect.Effect<import("@hobo/iac-alchemy").AlchemyBindleMapping>,
		);
		const database = mapped.primary.jobs;
		const worker = mapped.primary.web;
		expect(database).toMatchObject({ Type: "Cloudflare.D1Database" });
		expect(worker).toMatchObject({
			Type: "Cloudflare.Worker",
			Props: {
				env: { HOBO_RESOURCE_0: database },
				compatibility: { date: "2026-01-01", flags: ["nodejs_compat"] },
			},
		});
		if (!database?.FQN) throw new Error("mapped database missing");
		await bundleWorker(main, directory, "main.js");
		simulator = createWorkerd({
			compatibilityDate: "2026-01-01",
			compatibilityFlags: ["nodejs_compat"],
			modules: true,
			script: await readFile(join(directory, "main.js"), "utf8"),
			d1Databases: { HOBO_RESOURCE_0: database.FQN },
		});
		expect(
			await (await simulator.dispatchFetch("http://test/")).json(),
		).toEqual({ tag: "committed" });
		expect(
			await (await simulator.dispatchFetch("http://test/")).json(),
		).toEqual({ tag: "committed" });
	} finally {
		await simulator?.dispose();
		await rm(directory, { recursive: true, force: true });
	}
}, 120_000);

it("runs the durable queue in workerd against its D1 binding across requests", async () => {
	const directory = await mkdtemp(join(tmpdir(), "hobo-d1-queue-worker-"));
	let simulator: Miniflare | undefined;
	try {
		const mapped = await mappedQueue();
		const databaseId = mapped.primary.jobs?.FQN;
		if (!databaseId) throw new Error("mapped D1 database missing");
		await bundleWorker(
			fileURLToPath(
				new URL("./fixtures/cloudflare-d1-queue-app.ts", import.meta.url),
			),
			directory,
			"main.js",
		);
		simulator = createWorkerd({
			compatibilityDate: "2026-01-01",
			workers: [
				{
					name: "app",
					compatibilityFlags: ["nodejs_compat"],
					modules: true,
					script: await readFile(join(directory, "main.js"), "utf8"),
					d1Databases: { DB: databaseId },
				},
			],
		});
		expect(
			await (await simulator.dispatchFetch("http://test/denied")).json(),
		).toEqual({ tag: "unknown" });
		expect(
			await (await simulator.dispatchFetch("http://test/revoked")).json(),
		).toEqual({ tag: "unknown" });
		const database = await simulator.getD1Database("DB");
		expect(
			await createCloudflareD1QueueStore({ database, queueKey: "jobs" }).load(),
		).toEqual({ status: "missing" });
		expect(
			await (await simulator.dispatchFetch("http://test/enqueue")).json(),
		).toEqual({ tag: "committed" });
		expect(
			await (
				await simulator.dispatchFetch("http://test/forbidden-dequeue")
			).json(),
		).toEqual({ tag: "unknown", body: [] });
		expect(
			await (await simulator.dispatchFetch("http://test/enqueue")).json(),
		).toEqual({ tag: "committed" });
		expect(
			await (await simulator.dispatchFetch("http://test/dequeue")).json(),
		).toEqual({ tag: "committed", body: [4, 7] });
	} finally {
		await simulator?.dispose();
		await rm(directory, { recursive: true, force: true });
	}
});

it("reconciles a lost D1 write response through the asynchronous queue host", async () => {
	const simulator = createWorkerd({
		compatibilityDate: "2026-01-01",
		modules: true,
		script: "export default { fetch() { return new Response('ok'); } }",
		d1Databases: { DB: "queues" },
	});
	try {
		const database = await simulator.getD1Database("DB");
		let loseResponse = true;
		const store = createCloudflareD1QueueStore({
			queueKey: "jobs",
			database: {
				prepare(query) {
					return {
						bind(...values) {
							return {
								async all() {
									const result = await database
										.prepare(query)
										.bind(...values)
										.all();
									if (loseResponse && query.startsWith("INSERT")) {
										loseResponse = false;
										throw new Error("response lost");
									}
									return result;
								},
							};
						},
					};
				},
			},
		});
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
		const queue = createAtomicDurableQueue({ store, limits, now: () => 1000 });
		const host = createDurableQueueWitHost(queue, {
			limits,
			maxInFlight: 2,
			timeoutMs: 5000,
			now: () => 1000,
			authorize: () => true,
		});
		const message = {
			operation: { id: "v1.10000.abcdefghijklmn01", expiresAtMs: 10000n },
			message: {
				idempotencyKey: "job",
				body: new Uint8Array([0, 255, 7]),
				attributes: [{ key: "kind", value: "example" }],
			},
		};
		expect((await host.enqueue(message)).tag).toBe("unknown");
		expect((await host.enqueue(message)).tag).toBe("committed");
		const delivery = await host.dequeue({
			operation: { id: "v1.10000.abcdefghijklmn02", expiresAtMs: 10000n },
			maxMessages: 1,
			visibilityTimeoutMs: 10n,
		});
		expect(delivery.tag).toBe("committed");
		if (delivery.tag !== "committed") throw new Error("delivery failed");
		expect(delivery.val).toHaveLength(1);
		expect(delivery.val[0]?.body).toEqual(new Uint8Array([0, 255, 7]));
		expect(delivery.val[0]?.attributes).toEqual([
			{ key: "kind", value: "example" },
		]);
	} finally {
		await simulator.dispose();
	}
});
