import { fileURLToPath } from "node:url";
import {
	DurableObjectProvider,
	DurableObjectResource,
	Providers,
} from "@alchemy.run/rivet";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy/bindle";
import { inMemoryState, Stack } from "alchemy";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { createClient } from "rivetkit/client";
import { createRivetBindleMessagingMappers } from "../src/rivet-bindle-messaging-mapper.ts";
import { messagingBudget } from "./support/messaging-budget.js";

import {
	capturePoolHost,
	digestPoolSources,
	preparePoolBundle,
} from "./support/pool-fixture.js";
import { startFixtureEngine } from "./support/rivet-test-engine.js";
import { waitForHttpReady } from "./wait-for-http-ready.mts";

process.env.HOBO_TEST_TOPIC_EXPIRY = String(Date.now() + 120_000);
const topicless = process.env.HOBO_TEST_TOPICLESS === "1";
const fixturePrefix = topicless
	? "rivet-bindle-topicless"
	: "rivet-bindle-messaging";
const {
	application,
	composition,
	environmentDigest,
	deployed,
	registry,
	testRivetToken: token,
} = await import(`./fixtures/${fixturePrefix}-definition.mjs`);
const engine = await startFixtureEngine(token, 0);
const publicUrl = engine.endpoint;

let runner;

let client;
let budgetAuthority;
let routeAuthority;
try {
	await waitForHttpReady(publicUrl, engine.child);
	const asset = (path) => fileURLToPath(new URL(path, import.meta.url));
	const main = fileURLToPath(
		new URL(`./fixtures/${fixturePrefix}-main.mjs`, import.meta.url),
	);
	const definition = fileURLToPath(
		new URL(`./fixtures/${fixturePrefix}-definition.mjs`, import.meta.url),
	);
	const runtime = fileURLToPath(
		new URL(
			"../../../runtime/rivet/dist/durable-topic-actor.js",
			import.meta.url,
		),
	);
	const journal = fileURLToPath(
		new URL(
			"../../../../runtime/core/dist/durable-topic-journal.js",
			import.meta.url,
		),
	);
	const reducer = fileURLToPath(
		new URL(
			"../../../../runtime/core/dist/durable-topic-reducer.js",
			import.meta.url,
		),
	);
	const synchronousResult = asset(
		"../../../../runtime/core/dist/synchronous-result.js",
	);
	const topicLog = asset("../../../runtime/rivet/dist/durable-topic-log.js");
	const actorSynchronousResult = asset(
		"../../../runtime/rivet/dist/synchronous-result.js",
	);
	const queueRuntime = asset(
		"../../../runtime/rivet/dist/durable-queue-actor.js",
	);
	const queueHost = asset("../../../../runtime/core/dist/bindle-queue-host.js");
	const localQueueHost = asset(
		"../../../../runtime/core/dist/durable-queue-host.js",
	);
	const remoteQueueHost = asset(
		"../../../../runtime/core/dist/remote-durable-queue-host.js",
	);
	const compositionSource = asset("../src/rivet-bindle-messaging.ts");
	const boundedArray = asset("../src/rivet-bounded-array.ts");
	const kvSources = topicless
		? [
				"../src/rivet-kv-client.ts",
				"../src/rivet-topic-application.ts",
				"../src/rivet-http-topic-runtime.ts",
				"../src/rivet-kv-runtime.ts",
				"../src/rivet-kv-protocol.ts",
				"../src/rivet-kv-boundary.ts",
				"../src/rivet-kv-record.ts",
				"../../../../runtime/core/dist/bindle-kv-host.js",
				"../../../../runtime/core/dist/bindle-kv-grants.js",
			].map((path) => fileURLToPath(new URL(path, import.meta.url)))
		: [];
	const hashSources = () =>
		digestPoolSources([
			main,
			definition,
			runtime,
			journal,
			reducer,
			synchronousResult,
			topicLog,
			actorSynchronousResult,
			queueRuntime,
			queueHost,
			localQueueHost,
			remoteQueueHost,
			compositionSource,
			boundedArray,
			...kvSources,
		]);
	const sourceDigest = hashSources();
	const pool = capturePoolHost();
	const poolHost = pool.host;
	const mappers = createRivetBindleMessagingMappers({
		application: composition,
		source: {
			main,
			resourceName: "web",
			kind: process.env.HOBO_TEST_APP_KIND,
			actorName: "web",
			sourceDigest,
			sourceFence: {
				sourceDigest,
				environmentDigest,
				proofRef: "host:source",
				verify: () => hashSources() === sourceDigest,
			},
			registry,
			binding: application.http,
			verifySource: (claim) =>
				claim.main === main &&
				claim.registry === registry &&
				claim.binding === application.http &&
				hashSources() === sourceDigest,
		},
		poolDigest: `sha256:${"b".repeat(64)}`,
		isolationDigest: `sha256:${"c".repeat(64)}`,
		poolHost,
		verifyPool: ({ topicBus, topicBindings, queueBindings, kvBindings }) =>
			(topicless
				? topicBus === undefined && topicBindings.length === 0
				: topicBus !== undefined && topicBindings.length === 2) &&
			queueBindings.length === 1 &&
			kvBindings.length === (topicless ? 1 : 0),
	});
	let exposureAtReconcile;
	let reconciliations = 0;
	let reconciledResource;
	const providers = Layer.effect(
		Providers,
		Provider.collection([DurableObjectResource]),
	).pipe(
		Layer.provide(
			Provider.effect(
				DurableObjectResource,
				Effect.gen(function* () {
					const actual = yield* Provider.Provider(DurableObjectResource.Type);
					return {
						...actual,
						reconcile: (input) =>
							Effect.gen(function* () {
								reconciliations++;
								const snapshot = budgetAuthority.read("2026-01-02T00:00:00Z");
								exposureAtReconcile = {
									reservedMicros: snapshot.reservedMicros,
									unbounded: snapshot.unboundedExposureCount,
								};
								reconciledResource = yield* actual.reconcile(input);
								return reconciledResource;
							}),
					};
				}),
			).pipe(Layer.provide(DurableObjectProvider())),
		),
	);
	const stack = Stack(
		"Topic",
		{ providers, state: inMemoryState() },
		mapBindleToAlchemy(deployed, mappers, {
			assessRequirements: () => ({ status: "supported" }),
		}).pipe(Effect.map(() => ({}))),
	);
	const budget = messagingBudget(stack, main, sourceDigest);
	budgetAuthority = budget.budgetAuthority;
	routeAuthority = budget.routeAuthority;
	const plan = await budget.preview();
	if (plan.changes !== 1 || pool.main !== main)
		throw new Error("Alchemy selected the wrong pool main");
	if (reconciliations !== 0)
		throw new Error("preview reconciled the Rivet resource");
	const outcome = await budget.admit(() => reconciliations);
	if (
		outcome.admission.status !== "admitted" ||
		outcome.admission.budget.evaluation !== "allowed" ||
		outcome.admission.budget.reservation !== "held" ||
		reconciliations !== 1 ||
		reconciledResource?.name !== "web" ||
		exposureAtReconcile?.reservedMicros !== 1_500_000 ||
		exposureAtReconcile?.unbounded !== 0
	)
		throw new Error("Rivet reconciliation did not hold the priced budget");

	const { bundle, launch } = await preparePoolBundle();
	const runnerEnv = {
		PATH: process.env.PATH,
		NODE_ENV: "test",
		RIVET_ENDPOINT: publicUrl,
		RIVET_POOL: "default",
		HOBO_TEST_TOPIC_EXPIRY: process.env.HOBO_TEST_TOPIC_EXPIRY,
		HOBO_TEST_APP_KIND: process.env.HOBO_TEST_APP_KIND,
		HOBO_TEST_TOPICLESS: process.env.HOBO_TEST_TOPICLESS,
	};
	await bundle(pool.main, "node.mjs");
	runner = launch(runnerEnv, "rivet-bindle-messaging-pool-ready", "topic");
	await runner.waitForReady();
	client = createClient({
		endpoint: publicUrl,
		token,
		disableMetadataLookup: true,
	});
	const actor = client.web.getOrCreate(["tenant-a"]);
	const call = () => actor.fetch("/", { method: "GET" });
	const firstResponse = await call();
	const first = await firstResponse.json();
	const secondResponse = await call();
	const second = await secondResponse.json();
	const denied = await client.web
		.getOrCreate(["tenant-b"])
		.fetch("/", { method: "GET" });
	if (
		firstResponse.status !== 200 ||
		secondResponse.status !== 200 ||
		denied.status !== 403 ||
		first.queueTag !== "committed" ||
		(topicless && first.kvValue !== "hello") ||
		(!topicless &&
			(first.tag !== "committed" ||
				first.ordersSequence !== "1" ||
				first.auditTag !== "committed" ||
				first.auditMessageId !== "audit-1" ||
				first.auditSequence !== "1" ||
				first.messageId !== "order-1")) ||
		JSON.stringify(second) !== JSON.stringify(first)
	)
		throw new Error(
			`scoped topic application failed: ${JSON.stringify({ first, second, deniedStatus: denied.status })}`,
		);
	process.stdout.write("rivet-bindle-messaging-budget-live-ok");
} catch (error) {
	process.stderr.write(
		`Rivet engine log:\n${engine.log}\nRivet pool log:\n${runner?.log ?? ""}\n`,
	);
	throw error;
} finally {
	try {
		if (budgetAuthority) budgetAuthority.close();
		if (routeAuthority) routeAuthority.close();
		if (client) await client.dispose();
	} finally {
		await engine.stop(runner?.child, runner?.done);
	}
}
