import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DurableObjectResource, Providers } from "@alchemy.run/rivet";
import {
	alchemyTarget,
	createAlchemyIacProvider,
} from "@hobo/iac-alchemy/provider";
import { inMemoryState, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { createClient } from "rivetkit/client";
import { rivetDurableTopicResource } from "../src/index.ts";
import { events, registry } from "./fixtures/rivet-topic-definition.mjs";
import { testStateOwnership } from "./route-fixture.ts";
import {
	capturePoolHost,
	digestPoolSources,
	preparePoolBundle,
} from "./support/pool-fixture.js";
import { startFixtureEngine } from "./support/rivet-test-engine.js";
import { waitForHttpReady } from "./wait-for-http-ready.mts";

const token = "local-test-token";
const engine = await startFixtureEngine(token, 0);
const publicUrl = engine.endpoint;

let runner;

let client;
try {
	await waitForHttpReady(publicUrl, engine.child);
	const asset = (path) => fileURLToPath(new URL(path, import.meta.url));
	const main = fileURLToPath(
		new URL("./fixtures/rivet-topic-main.mjs", import.meta.url),
	);
	const definition = fileURLToPath(
		new URL("./fixtures/rivet-topic-definition.mjs", import.meta.url),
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
		]);
	const sourceDigest = hashSources();
	const pool = capturePoolHost();
	const poolHost = pool.host;
	const source = {
		main,
		resourceName: "events",
		bindleName: "topic-app",
		sourceDigest,
		sourceFence: {
			sourceDigest,
			environmentDigest: `sha256:${"d".repeat(64)}`,
			proofRef: "host:source",
			verify: () => hashSources() === sourceDigest,
		},
		poolDigest: `sha256:${"b".repeat(64)}`,
		isolationDigest: `sha256:${"c".repeat(64)}`,
		poolHost,
		registry,
		binding: events,
		verifySource: (claim) =>
			claim.main === main &&
			claim.registry === registry &&
			claim.binding === events &&
			hashSources() === sourceDigest,
	};
	const providers = Layer.effect(
		Providers,
		Provider.collection([DurableObjectResource]),
	).pipe(
		Layer.provide(
			Provider.succeed(DurableObjectResource, {
				reconcile: () =>
					Effect.succeed({
						name: "events",
						pool: "pool",
						endpoint: publicUrl,
						namespace: "test",
						token: undefined,
					}),
				delete: () => Effect.void,
			}),
		),
	);
	const stack = Stack(
		"Topic",
		{ providers, state: inMemoryState() },
		rivetDurableTopicResource(source).pipe(Effect.map(() => ({}))),
	);
	process.env.ALCHEMY_HOME = join(process.cwd(), "auth");
	const provider = createAlchemyIacProvider({
		stateOwnership: testStateOwnership,
		stack,
		runtimeLayer: Alchemist.layer(),
		runtimeDirectory: process.cwd(),
		composite: {
			proofRef: "host:source",
			environmentDigest: `sha256:${"d".repeat(64)}`,
			sourceRequirements: [
				{
					resourceId: "events",
					resourceType: "Rivet.DurableObject",
					bindleName: "topic-app",
					applicationName: "events",
					sourceKind: "rivet-async-topic",
					sourcePath: main,
				},
			],
			verifyEnvironment: () => true,
			verifyPlan: ({ sourceClaims }) =>
				sourceClaims.length === 1 && sourceClaims[0]?.sourcePath === main,
		},
		target: alchemyTarget({
			targetId: "yard",
			tenantId: "tenant",
			stackName: "Topic",
			stage: "test",
			programResourceId: "topic",
			sourceDigest,
			inventoryEvidenceRef: "inventory:1",
			resources: [
				{
					resourceId: "events",
					resourceType: "Rivet.DurableObject",
					providerId: "fixture-host",
					providerAccountRef: "account",
					productId: "actor",
				},
			],
		}),
		financial: {
			assess: (inventory) => ({ inventory }),
			admit: async () => {
				throw new Error("unexpected admission");
			},
			revalidate: () => true,
			uncertain: () => {},
		},
	});
	const plan = await provider.preview({
		programId: "topic",
		deploymentId: "d",
		resourceId: "topic",
		provider: "fixture-host",
		driver: "external",
		action: "apply",
		stackName: "Topic",
	});
	if (plan.changes !== 1 || pool.main !== main)
		throw new Error("Alchemy selected the wrong pool main");

	const { bundle, launch } = await preparePoolBundle();
	const runnerEnv = {
		PATH: process.env.PATH,
		NODE_ENV: "test",
		RIVET_ENDPOINT: publicUrl,
		RIVET_TOKEN: token,
		RIVET_POOL: "default",
	};
	await bundle(pool.main, "node.mjs");
	runner = launch(runnerEnv, "rivet-topic-pool-ready", "topic");
	await runner.waitForReady();
	client = createClient({
		endpoint: publicUrl,
		token,
		disableMetadataLookup: true,
	});
	const actor = client.events.getOrCreate(["tenant-a"]);
	const canonical = (value) => {
		// oxlint-disable-next-line anti-slop/no-runtime-typeof -- SAFETY: this fixture canonicalizes only its own JSON literals.
		if (value === null || typeof value !== "object")
			return JSON.stringify(value);
		if (Array.isArray(value)) return `[${value.map(canonical).join(",")}]`;
		return `{${Object.keys(value)
			.sort()
			.map((key) => `${JSON.stringify(key)}:${canonical(value[key])}`)
			.join(",")}}`;
	};
	const call = (path, data, authorization = "test") =>
		actor.fetch(`/${path}`, {
			method: "POST",
			headers: { authorization },
			body: canonical(data),
		});
	const expiresAtMs = Date.now() + 60_000;
	const op = (n) => ({
		id: `v1.${expiresAtMs}.${String(n).padStart(16, "0")}`,
		expiresAtMs,
	});
	const created = await call("ensure-topic", {
		operation: op(1),
		topic: "orders",
	});
	const first = await created.json();
	if (
		created.status !== 200 ||
		first.status !== "committed" ||
		first.value.topic !== "orders"
	)
		throw new Error(`topic creation failed: ${JSON.stringify(first)}`);
	const publication = {
		operation: op(2),
		topic: "orders",
		message: { id: "m", subject: "created", payload: "AAH/", attributes: [] },
	};
	const published = await (await call("publish", publication)).json();
	const retried = await (await call("publish", publication)).json();
	if (
		published.status !== "committed" ||
		published.value.sequence !== 1 ||
		JSON.stringify(retried) !== JSON.stringify(published)
	)
		throw new Error("topic publication or durable retry failed");
	const page = await (
		await call("read-log", { topic: "orders", afterSequence: 0, limit: 4 })
	).json();
	if (
		page.status !== "ok" ||
		page.messages.length !== 1 ||
		page.messages[0].payload !== "AAH/"
	)
		throw new Error("topic retained log mismatch");
	const subscription = {
		operation: op(4),
		subscription: {
			topic: "orders",
			consumerGroup: "workers",
			deadLetterTopic: "dlq",
			maxDeliveryAttempts: 2,
			startAt: "earliest",
		},
	};
	const unsupported = await (
		await call("ensure-subscription", subscription)
	).json();
	const unsupportedRetry = await (
		await call("ensure-subscription", subscription)
	).json();
	if (
		unsupported.status !== "rejected" ||
		unsupported.code !== "unsupported" ||
		JSON.stringify(unsupportedRetry) !== JSON.stringify(unsupported)
	)
		throw new Error("unsupported group operation was not durably rejected");
	const denied = await call(
		"ensure-topic",
		{ operation: op(3), topic: "forbidden" },
		"wrong",
	);
	if (
		denied.status !== 503 ||
		(await denied.json()).error !== "authority-unavailable"
	)
		throw new Error("topic authorization failed");
	const forbidden = await (
		await call("read-log", { topic: "forbidden", afterSequence: 0, limit: 1 })
	).json();
	if (forbidden.status !== "rejected" || forbidden.code !== "not-found")
		throw new Error("unauthorized topic mutation took effect");
	process.stdout.write("rivet-topic-live-ok");
} catch (error) {
	process.stderr.write(
		`Rivet engine log:\n${engine.log}\nRivet pool log:\n${runner?.log ?? ""}\n`,
	);
	throw error;
} finally {
	try {
		if (client) await client.dispose();
	} finally {
		await engine.stop(runner?.child, runner?.done);
	}
}
