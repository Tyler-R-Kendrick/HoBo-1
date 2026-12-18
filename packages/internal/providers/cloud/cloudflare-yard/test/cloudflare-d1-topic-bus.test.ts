import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { durableMessagingOperation } from "@hobo/core";
import {
	type AlchemyBindleMapping,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import {
	createDurableMessagingLifecycle,
	createDurableMessagingLimitsGrant,
	DURABLE_MESSAGING_WIT_INTERFACE,
	instantiateDurableMessagingAsync,
} from "@hobo/runtime-core/durable-messaging-host";
import * as Bundle from "alchemy/Bundle/Bundle";
import * as Namespace from "alchemy/Namespace";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import type { Miniflare } from "miniflare";
import { expect, it, vi } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import { testStack } from "../../../../testing/conformance/test/stack-fixture.js";
import { cloudflareBindleMappers } from "../src/cloudflare.js";
import { createCloudflareD1QueueStore } from "../src/cloudflare-d1-queue.js";
import {
	cloudflareD1TopicBusesMapper,
	cloudflareD1TopicBusMapper,
	withCloudflareD1TopicBus,
	withCloudflareD1TopicBuses,
} from "../src/cloudflare-d1-topic-bus.js";
import {
	createCloudflareD1TopicBusPort,
	createCloudflareD1TopicWorkerHost,
} from "../src/cloudflare-d1-topic-bus-runtime.js";
import {
	bindleCloudflareWorker,
	cloudflareBindings,
} from "../src/cloudflare-runtime.js";
import { application as workerApplication } from "./fixtures/cloudflare-d1-worker-topic-app.js";
import { bundleWorker } from "./worker-bundle.js";
import { createWorkerd } from "./workerd.js";

const options = {
	assessRequirements: () => ({ status: "supported" as const }),
};

async function mappedBus() {
	const app = bindle("shop", (b) => ({
		orders: b.topic().allow("publish", "subscribe"),
		dead: b.topic().allow("publish", "subscribe"),
	}));
	const selected = withCloudflareD1TopicBus(app, ["orders", "dead"]);
	const mapping = mapBindleToAlchemy(
		selected,
		{ topic: cloudflareD1TopicBusMapper(["dead", "orders"]) },
		options,
	);
	return Effect.runPromise(
		Effect.provideService(mapping, StackContext, {
			name: "shop",
			stage: "test",
			resources: {},
			bindings: {},
			actions: {},
		}) as Effect.Effect<AlchemyBindleMapping>,
	);
}

it("maps a bounded topic bus to one primary-read Alchemy D1 database", async () => {
	const mapped = await mappedBus();
	expect(mapped.resources).toHaveLength(1);
	expect(mapped.primary.orders).toBe(mapped.primary.dead);
	expect(mapped.primary.dead).toMatchObject({
		Type: "Cloudflare.D1Database",
		FQN: "dead",
		Props: { readReplication: { mode: "disabled" } },
	});
	expect(() => cloudflareD1TopicBusMapper(["orders", "orders"])).toThrow(
		"Duplicate",
	);
	const app = bindle("shop", (b) => ({
		orders: b.topic(),
		dead: b.topic(),
		other: b.topic(),
	}));
	const selected = withCloudflareD1TopicBus(app, ["orders", "dead", "other"]);
	expect(() =>
		mapBindleToAlchemy(
			selected,
			{ topic: cloudflareD1TopicBusMapper(["orders", "dead"]) },
			options,
		),
	).toThrow("must match all declared topics");
});

it("binds an isolated topic bus to a Worker and revokes it after the request", async () => {
	let retained:
		| ReturnType<ReturnType<typeof cloudflareBindings>["topic"]>
		| undefined;
	let retainedWit:
		| ReturnType<ReturnType<typeof cloudflareBindings>["topicWit"]>
		| undefined;
	const app = bindle("shop", (b) => {
		const orders = b.topic().allow("publish", "subscribe");
		const dead = b.topic().allow("publish");
		return {
			orders,
			dead,
			web: b
				.web((context) => async () => {
					const bindings = cloudflareBindings(context);
					retained = bindings.topic("orders");
					retainedWit = bindings.topicWit("orders");
					expect(bindings.topicWit("dead")).toBe(retainedWit);
					expect(() => bindings.topicWit("missing")).toThrow();
					const result = await retained.publish({
						operation: { id: "v1.10000.abcdefghijklmn01", expiresAtMs: 10000n },
						message: {
							id: "order",
							subject: "created",
							payload: new Uint8Array([1]),
							attributes: [],
						},
					});
					const subscription = await retained.ensureSubscription({
						operation: { id: "v1.10000.abcdefghijklmn02", expiresAtMs: 10000n },
						consumerGroup: "workers",
						maxDeliveryAttempts: 1,
						startAt: "earliest",
					});
					const received = await retained.consume({
						operation: { id: "v1.10000.abcdefghijklmn03", expiresAtMs: 10000n },
						consumerGroup: "workers",
						maxMessages: 1,
						visibilityTimeoutMs: 10n,
					});
					return Response.json({
						tag: result.tag,
						subscription: subscription.tag,
						received: received.tag,
						count: received.tag === "committed" ? received.val.length : -1,
					});
				})
				.with(sessionReplay({ enabled: false }))
				.dependsOn(orders, dead),
		};
	});
	const selected = withCloudflareD1TopicBus(app, ["orders", "dead"]);
	expect(() => bindleCloudflareWorker(selected, "web")).toThrow(
		"explicit topic host",
	);
	const incomplete = bindle("shop", (b) => {
		const orders = b.topic().allow("publish");
		const dead = b.topic().allow("publish");
		return {
			orders,
			dead,
			web: b
				.web(() => async () => new Response("ok"))
				.with(sessionReplay({ enabled: false }))
				.dependsOn(orders),
		};
	});
	expect(() =>
		bindleCloudflareWorker(
			withCloudflareD1TopicBus(incomplete, ["orders", "dead"]),
			"web",
		),
	).toThrow("all topic bus members");
	const simulator = createWorkerd({
		compatibilityDate: "2026-01-01",
		modules: true,
		script: "export default { fetch() { return new Response('ok'); } }",
		d1Databases: { DB: "topic", OTHER: "other" },
	});
	try {
		const database = await simulator.getD1Database("DB");
		const other = await simulator.getD1Database("OTHER");
		const environment = { HOBO_RESOURCE_0: database };
		let swapOnDisclosure = false;
		let busKey = "topics";
		const host = createCloudflareD1TopicWorkerHost({
			bus: {
				scope: { tenant: "tenant", instance: "shop" },
				semanticDigest: `sha256:${"a".repeat(64)}`,
				now: () => 1000,
				authorize: () => true,
			},
			busKey: () => busKey,
			subscriptions: (name) =>
				name === "orders"
					? [{ consumerGroup: "workers", deadLetterTopic: "dead" }]
					: [],
			host: {
				lifecycle: createDurableMessagingLifecycle({ maxInFlight: 1 }),
				limitsGrant: createDurableMessagingLimitsGrant(),
				verify: (claim) => {
					if (
						swapOnDisclosure &&
						claim.request.method === "publish" &&
						claim.request.phase === "disclose"
					)
						environment.HOBO_RESOURCE_0 = other;
					return claim.database === database && claim.busKey === "topics";
				},
			},
		});
		const otherBus = createCloudflareD1TopicWorkerHost({
			bus: {
				scope: { tenant: "tenant", instance: "shop" },
				semanticDigest: `sha256:${"a".repeat(64)}`,
				now: () => 1000,
				authorize: () => true,
			},
			busKey: () => "topics",
			subscriptions: (name) =>
				name === "orders"
					? [{ consumerGroup: "workers", deadLetterTopic: "outside" }]
					: [],
			host: {
				lifecycle: createDurableMessagingLifecycle(),
				limitsGrant: createDurableMessagingLimitsGrant(),
				verify: () => true,
			},
		});
		expect(() =>
			otherBus.createTopicScope({
				database,
				bindleName: "shop",
				applicationName: "web",
				current: () => true,
				bindings: [
					{ name: "dead", allow: ["publish"] },
					{ name: "orders", allow: ["publish", "subscribe"] },
				],
			}),
		).toThrow("scope_topic_mismatch");
		expect(
			await createCloudflareD1QueueStore({
				database,
				queueKey: "topics",
			}).load(),
		).toMatchObject({ status: "missing" });
		const worker = bindleCloudflareWorker(selected, "web", host);
		const response = await worker.fetch(
			new Request("https://app.test"),
			environment,
		);
		expect(await response.json()).toEqual({
			tag: "committed",
			subscription: "committed",
			received: "committed",
			count: 1,
		});
		if (!retainedWit) throw new Error("topic host missing");
		expect(await retainedWit.limits()).toEqual({ tag: "unavailable" });
		vi.stubGlobal("WebAssembly", { Suspending: () => {}, promising: () => {} });
		try {
			const instantiate = vi.fn(() => "ready");
			expect(
				await instantiateDurableMessagingAsync(retainedWit, {
					component: {
						digest: `sha256:${"a".repeat(64)}`,
						imports: [DURABLE_MESSAGING_WIT_INTERFACE],
						instantiate,
					},
					verify: () => true,
				}),
			).toEqual({ status: "unknown" });
			expect(instantiate).not.toHaveBeenCalled();
		} finally {
			vi.unstubAllGlobals();
		}
		expect(
			await retained?.publish({
				operation: { id: "v1.10000.abcdefghijklmn02", expiresAtMs: 10000n },
				message: {
					id: "later",
					subject: "created",
					payload: new Uint8Array([2]),
					attributes: [],
				},
			}),
		).toMatchObject({ tag: "unknown" });
		swapOnDisclosure = true;
		const changed = await worker.fetch(
			new Request("https://app.test"),
			environment,
		);
		expect(await changed.json()).toEqual({
			tag: "unknown",
			subscription: "unknown",
			received: "unknown",
			count: -1,
		});
		swapOnDisclosure = false;
		await expect(
			worker.fetch(new Request("https://app.test"), {
				HOBO_RESOURCE_0: other,
				HOBO_RESOURCE_1: other,
			}),
		).rejects.toThrow("binding_changed");
		busKey = "changed";
		await expect(
			worker.fetch(new Request("https://app.test"), {
				HOBO_RESOURCE_0: database,
			}),
		).rejects.toThrow("binding_changed");
	} finally {
		await simulator.dispose();
	}
}, 120_000);

it("maps and runs a Worker with its Alchemy topic database in workerd", async () => {
	const directory = await mkdtemp(
		join(tmpdir(), "hobo-d1-topic-bound-worker-"),
	);
	let simulator: Miniflare | undefined;
	try {
		const main = fileURLToPath(
			new URL("./fixtures/cloudflare-d1-worker-topic-app.ts", import.meta.url),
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
							proofRef: "test:worker-topic",
							verify: () => true,
						},
					}),
					topic: cloudflareD1TopicBusMapper(["dead", "orders"]),
				},
				options,
			).pipe(
				Effect.provideService(StackContext, testStack("shop")),
			) as Effect.Effect<AlchemyBindleMapping>,
		);
		const database = mapped.primary.dead;
		expect(mapped.primary.orders).toBe(database);
		expect(database).toMatchObject({ Type: "Cloudflare.D1Database" });
		expect(mapped.primary.web).toMatchObject({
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

it("preserves shared topic identity inside an Alchemy namespace", async () => {
	const app = bindle("shop", (b) => ({ orders: b.topic(), dead: b.topic() }));
	const selected = withCloudflareD1TopicBus(app, ["orders", "dead"]);
	const program = mapBindleToAlchemy(
		selected,
		{ topic: cloudflareD1TopicBusMapper(["orders", "dead"]) },
		options,
	);
	const result = await Effect.runPromise(
		Effect.provideService(Namespace.push("prod", program), StackContext, {
			name: "shop",
			stage: "test",
			resources: {},
			bindings: {},
			actions: {},
		}) as Effect.Effect<AlchemyBindleMapping>,
	);
	expect(result.primary.orders).toBe(result.primary.dead);
	expect(result.primary.dead?.FQN).toBe("prod/dead");
});

it("maps disjoint topic buses to separate D1 databases and isolates their journals", async () => {
	const app = bindle("shop", (b) => ({
		orders: b.topic().allow("publish", "subscribe"),
		dead: b.topic().allow("publish", "subscribe"),
		alerts: b.topic().allow("publish", "subscribe"),
		discard: b.topic().allow("publish", "subscribe"),
	}));
	const groups = [
		["orders", "dead"],
		["discard", "alerts"],
	] as const;
	const selected = withCloudflareD1TopicBuses(app, groups);
	const mapping = mapBindleToAlchemy(
		selected,
		{
			topic: cloudflareD1TopicBusesMapper([
				["alerts", "discard"],
				["dead", "orders"],
			]),
		},
		options,
	);
	const mapped = await Effect.runPromise(
		Effect.provideService(mapping, StackContext, {
			name: "shop",
			stage: "test",
			resources: {},
			bindings: {},
			actions: {},
		}) as Effect.Effect<AlchemyBindleMapping>,
	);
	expect(mapped.resources).toHaveLength(2);
	expect(mapped.primary.orders).toBe(mapped.primary.dead);
	expect(mapped.primary.alerts).toBe(mapped.primary.discard);
	const namespaced = await Effect.runPromise(
		Effect.provideService(Namespace.push("prod", mapping), StackContext, {
			name: "shop",
			stage: "test",
			resources: {},
			bindings: {},
			actions: {},
		}) as Effect.Effect<AlchemyBindleMapping>,
	);
	expect(namespaced.primary.orders).toBe(namespaced.primary.dead);
	expect(namespaced.primary.alerts).toBe(namespaced.primary.discard);
	expect(namespaced.primary.orders?.FQN).toBe("prod/dead");
	expect(namespaced.primary.alerts?.FQN).toBe("prod/alerts");
	const orders = mapped.primary.orders;
	const alerts = mapped.primary.alerts;
	if (!orders?.FQN || !alerts?.FQN)
		throw new Error("mapped topic databases missing");
	expect(orders.FQN).not.toBe(alerts.FQN);
	expect(orders).toMatchObject({
		Type: "Cloudflare.D1Database",
		Props: { readReplication: { mode: "disabled" } },
	});
	expect(alerts).toMatchObject({
		Type: "Cloudflare.D1Database",
		Props: { readReplication: { mode: "disabled" } },
	});
	const simulator = createWorkerd({
		compatibilityDate: "2026-01-01",
		modules: true,
		script: "export default { fetch() { return new Response('ok'); } }",
		d1Databases: { ORDERS: orders.FQN, ALERTS: alerts.FQN },
	});
	try {
		const base = {
			busKey: "bus",
			scope: { tenant: "tenant", instance: "shop" },
			semanticDigest: `sha256:${"a".repeat(64)}`,
			now: () => 1000,
			authorize: () => true,
		};
		const first = createCloudflareD1TopicBusPort({
			...base,
			database: await simulator.getD1Database("ORDERS"),
			topic: "orders",
			additionalTopics: ["dead"],
		});
		const second = createCloudflareD1TopicBusPort({
			...base,
			database: await simulator.getD1Database("ALERTS"),
			topic: "alerts",
			additionalTopics: ["discard"],
		});
		const operation = (id: string) =>
			durableMessagingOperation(10_000, id.padStart(16, "0"));
		expect(
			await first.port.publish({
				operation: operation("1"),
				topic: "orders",
				message: {
					id: "one",
					subject: "created",
					payload: new Uint8Array([7]),
					attributes: [],
				},
			}),
		).toMatchObject({ status: "committed" });
		expect(await second.store.load()).toEqual({ status: "missing" });
		const before = await first.store.load();
		expect(
			await first.port.ensureSubscription({
				operation: operation("2"),
				subscription: {
					topic: "orders",
					consumerGroup: "workers",
					deadLetterTopic: "discard",
					maxDeliveryAttempts: 1,
					startAt: "earliest",
				},
			}),
		).toMatchObject({ status: "unknown" });
		expect(await first.store.load()).toEqual(before);
		expect(
			await second.port.publish({
				operation: operation("3"),
				topic: "alerts",
				message: {
					id: "two",
					subject: "notice",
					payload: new Uint8Array([8]),
					attributes: [],
				},
			}),
		).toMatchObject({ status: "committed" });
		expect(await first.store.load()).toEqual(before);
		let combinedHost:
			| ReturnType<ReturnType<typeof cloudflareBindings>["topicsWit"]>
			| undefined;
		const application = bindle("shop", (b) => {
			const orders = b.topic().allow("publish");
			const dead = b.topic().allow("publish");
			const alerts = b.topic().allow("publish");
			const discard = b.topic().allow("publish");
			return {
				orders,
				dead,
				alerts,
				discard,
				web: b
					.web((context) => async () => {
						const bindings = cloudflareBindings(context);
						const ordersHost = bindings.topicWit("orders");
						const alertsHost = bindings.topicWit("alerts");
						combinedHost = bindings.topicsWit();
						const op = (id: string) => ({
							id: `v1.10000.${id.padStart(16, "0")}`,
							expiresAtMs: 10000n,
						});
						const message = {
							subject: "created",
							payload: new Uint8Array([9]),
							attributes: [],
						};
						const beforeCross = await Promise.all([
							first.store.load(),
							second.store.load(),
						]);
						const crossed = await ordersHost.publish({
							operation: op("4"),
							topic: "alerts",
							message: { ...message, id: "crossed" },
						});
						const afterCross = await Promise.all([
							first.store.load(),
							second.store.load(),
						]);
						const unchanged = beforeCross.every(
							(value, index) =>
								value.status === "available" &&
								afterCross[index]?.status === "available" &&
								value.revision === afterCross[index].revision,
						);
						const witDead = await ordersHost.publish({
							operation: op("5"),
							topic: "dead",
							message: { ...message, id: "wit-dead" },
						});
						const witDiscard = await alertsHost.publish({
							operation: op("6"),
							topic: "discard",
							message: { ...message, id: "wit-discard" },
						});
						const combinedOrders = await combinedHost.publish({
							operation: op("7"),
							topic: "orders",
							message: { ...message, id: "combined-orders" },
						});
						const combinedAlerts = await combinedHost.publish({
							operation: op("8"),
							topic: "alerts",
							message: { ...message, id: "combined-alerts" },
						});
						const combinedMissing = await combinedHost.publish({
							operation: op("9"),
							topic: "missing",
							message: { ...message, id: "combined-missing" },
						});
						return Response.json({
							crossed: crossed.tag,
							unchanged,
							aliases:
								bindings.topicWit("dead") === ordersHost &&
								bindings.topicWit("discard") === alertsHost,
							distinct: ordersHost !== alertsHost,
							witDead: witDead.tag,
							witDiscard: witDiscard.tag,
							combinedOrders: combinedOrders.tag,
							combinedAlerts: combinedAlerts.tag,
							combinedMissing: combinedMissing.tag,
							combinedCached: combinedHost === bindings.topicsWit(),
						});
					})
					.with(sessionReplay({ enabled: false }))
					.dependsOn(orders, dead, alerts, discard),
			};
		});
		const host = createCloudflareD1TopicWorkerHost({
			bus: {
				scope: base.scope,
				semanticDigest: base.semanticDigest,
				now: base.now,
				authorize: base.authorize,
			},
			busKey: () => "bus",
			subscriptions: () => [],
			host: {
				lifecycle: createDurableMessagingLifecycle(),
				limitsGrant: createDurableMessagingLimitsGrant(),
				verify: () => true,
			},
		});
		const worker = bindleCloudflareWorker(
			withCloudflareD1TopicBuses(application, groups),
			"web",
			host,
		);
		const ordersDb = await simulator.getD1Database("ORDERS");
		const alertsDb = await simulator.getD1Database("ALERTS");
		const response = await worker.fetch(new Request("https://app.test"), {
			HOBO_RESOURCE_0: alertsDb,
			HOBO_RESOURCE_1: ordersDb,
			HOBO_RESOURCE_2: alertsDb,
			HOBO_RESOURCE_3: ordersDb,
		});
		expect(await response.json()).toEqual({
			crossed: "unknown",
			unchanged: true,
			aliases: true,
			distinct: true,
			witDead: "committed",
			witDiscard: "committed",
			combinedOrders: "committed",
			combinedAlerts: "committed",
			combinedMissing: "unknown",
			combinedCached: true,
		});
		expect(await combinedHost?.limits()).toEqual({ tag: "unavailable" });
	} finally {
		await simulator.dispose();
	}
}, 120_000);

it("rejects overlapping, incomplete and malformed topic bus partitions", () => {
	const app = bindle("shop", (b) => ({
		orders: b.topic(),
		dead: b.topic(),
		alerts: b.topic(),
		discard: b.topic(),
	}));
	expect(() =>
		cloudflareD1TopicBusesMapper([
			["orders", "dead"],
			["orders", "alerts"],
		]),
	).toThrow("must not overlap");
	expect(() => withCloudflareD1TopicBuses(app, [])).toThrow(
		"bounded, nonempty",
	);
	expect(() => cloudflareD1TopicBusesMapper([["orders"]])).toThrow(
		"two or more",
	);
	const sparse: (readonly string[])[] = [];
	sparse.length = 1;
	expect(() => cloudflareD1TopicBusesMapper(sparse)).toThrow(
		"bounded, nonempty",
	);
	const selected = withCloudflareD1TopicBuses(app, [
		["orders", "dead"],
		["alerts", "discard"],
	]);
	expect(() =>
		mapBindleToAlchemy(
			selected,
			{ topic: cloudflareD1TopicBusesMapper([["orders", "dead"]]) },
			options,
		),
	).toThrow("must match all declared topics");
	expect(() =>
		mapBindleToAlchemy(
			selected,
			{
				topic: cloudflareD1TopicBusesMapper([
					["orders", "alerts"],
					["dead", "discard"],
				]),
			},
			options,
		),
	).toThrow("exact shared runtime choice");
});

it("routes a durable topic and dead-letter topic through mapped D1 in workerd", async () => {
	const directory = await mkdtemp(join(tmpdir(), "hobo-d1-topic-bus-"));
	let simulator: Miniflare | undefined;
	try {
		const mapped = await mappedBus();
		const databaseId = mapped.primary.dead?.FQN;
		if (!databaseId) throw new Error("mapped D1 database missing");
		await Effect.runPromise(
			Bundle.build(
				{
					input: fileURLToPath(
						new URL(
							"./fixtures/cloudflare-d1-topic-bus-app.ts",
							import.meta.url,
						),
					),
					platform: "node",
					resolve: { conditionNames: [...Bundle.NODE_CONDITION_NAMES] },
					plugins: [],
				},
				{
					dir: directory,
					format: "esm",
					entryFileNames: "main.js",
					codeSplitting: false,
				},
			),
		);
		simulator = createWorkerd({
			compatibilityDate: "2026-01-01",
			compatibilityFlags: ["nodejs_compat"],
			modules: true,
			script: await readFile(join(directory, "main.js"), "utf8"),
			d1Databases: { DB: databaseId },
		});
		const response = await simulator.dispatchFetch("http://test/");
		expect(response.status).toBe(200);
		expect(await response.json()).toEqual({
			subscription: "committed",
			publish: "unknown",
			replay: "committed",
			nack: "committed",
			deadSubscription: "committed",
			received: "committed",
			bound: "committed",
			boundDead: "committed",
			denied: "unknown",
			deniedPreservedState: true,
			mismatchedTopicRejected: true,
			invalidVerifierRejected: true,
			revoked: "unknown",
			payload: [0, 255],
			source: "orders",
		});
	} finally {
		await simulator?.dispose();
		await rm(directory, { recursive: true, force: true });
	}
}, 120_000);
