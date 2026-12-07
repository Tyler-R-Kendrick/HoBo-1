import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { mkdir, symlink, writeFile } from "node:fs/promises";
import { createRequire } from "node:module";
import { createServer } from "node:net";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DurableObjectResource, Providers } from "@alchemy.run/rivet";
import { createAtomicDocumentEngine } from "@hobo/data-core";
import {
	alchemyTarget,
	createAlchemyIacProvider,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import { createRivetDocumentClient } from "@hobo/runtime-rivet";
import { inMemoryState, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Bundle from "alchemy/Bundle/Bundle";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { createClient } from "rivetkit/client";
import { createRivetBindleMessagingMappers } from "../src/rivet-bindle-messaging-mapper.ts";
import { testStateOwnership } from "./route-fixture.ts";

const require = createRequire(import.meta.url);
const rivetRequire = createRequire(require.resolve("rivetkit"));
const { getEnginePath } = rivetRequire("@rivetkit/engine-cli");

const reservePort = () =>
	new Promise((resolve, reject) => {
		const server = createServer();
		server.once("error", reject);
		server.listen(0, "127.0.0.1", () =>
			resolve([server.address().port, server]),
		);
	});
const ports = await Promise.all(Array.from({ length: 3 }, reservePort));
const [enginePort, peerPort, metricsPort] = ports.map(([port]) => port);
for (const [, server] of ports)
	await new Promise((resolve) => server.close(resolve));

process.env.HOBO_TEST_TOPIC_EXPIRY = String(Date.now() + 120_000);
const {
	application,
	composition,
	bus,
	document,
	kvActor,
	kvBinding,
	bucketActor,
	bucketBinding,
	schema,
	deployed,
	registry,
	testRivetToken: token,
} = await import("./fixtures/rivet-composed-definition.mjs");
const logDirectory = join(process.cwd(), "log");
const objects = join(process.cwd(), "objects");
await mkdir(logDirectory);
await mkdir(objects);
const publicUrl = `http://127.0.0.1:${enginePort}`;
const config = {
	auth: { admin_token: token },
	guard: { host: "127.0.0.1", port: enginePort },
	api_peer: { host: "127.0.0.1", port: peerPort },
	metrics: { host: "127.0.0.1", port: metricsPort },
	topology: {
		datacenter_label: 1,
		datacenters: {
			default: {
				datacenter_label: 1,
				is_leader: true,
				public_url: publicUrl,
				peer_url: `http://127.0.0.1:${peerPort}`,
			},
		},
	},
	storage: {
		log_directory: logDirectory,
		auto_provision_partitions: 1,
		balancing: { enabled: false },
		log_shard: {
			max_disk_bytes: 268435456,
			segment_bytes: 16777216,
			preallocate_segments: 1,
		},
		cold_store: { disk_cache_bytes: 0 },
		write_to_cold_after_ms: 500,
		stop_timeout_ms: 1500,
		stop_teardown_ms: 1000,
	},
	object_storage: { primary: { file_system: { path: objects } } },
	telemetry: { enabled: false },
	runtime: {
		worker_shutdown_duration: 1,
		guard_shutdown_duration: 1,
		force_shutdown_duration: 5,
	},
};
const configFile = join(process.cwd(), "engine.json");
await writeFile(configFile, JSON.stringify(config));
const engine = spawn(getEnginePath(), ["--config", configFile], {
	stdio: ["ignore", "pipe", "pipe"],
});
let engineLog = "";
for (const stream of [engine.stdout, engine.stderr]) {
	stream.on("data", (chunk) => {
		engineLog = (engineLog + chunk).slice(-12000);
	});
}
const engineDone = once(engine, "exit");
let runner;
let runnerDone;
let runnerLog = "";
let client;
try {
	const startupDeadline = Date.now() + 30_000;
	let ready = false;
	while (Date.now() < startupDeadline) {
		if (engine.exitCode !== null || engine.signalCode !== null)
			throw new Error("Rivet engine exited before becoming ready");
		try {
			const response = await fetch(publicUrl, {
				signal: AbortSignal.timeout(500),
			});
			await response.arrayBuffer();
			ready = true;
			break;
		} catch {
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
	}
	if (!ready)
		throw new Error("Rivet engine did not become ready within 30 seconds");
	const main = fileURLToPath(
		new URL("./fixtures/rivet-composed-main.mjs", import.meta.url),
	);
	const definition = fileURLToPath(
		new URL("./fixtures/rivet-composed-definition.mjs", import.meta.url),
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
	const synchronousResult = fileURLToPath(
		new URL(
			"../../../../runtime/core/dist/synchronous-result.js",
			import.meta.url,
		),
	);
	const topicLog = fileURLToPath(
		new URL(
			"../../../runtime/rivet/dist/durable-topic-log.js",
			import.meta.url,
		),
	);
	const actorSynchronousResult = fileURLToPath(
		new URL(
			"../../../runtime/rivet/dist/synchronous-result.js",
			import.meta.url,
		),
	);
	const queueRuntime = fileURLToPath(
		new URL(
			"../../../runtime/rivet/dist/durable-queue-actor.js",
			import.meta.url,
		),
	);
	const queueHost = fileURLToPath(
		new URL(
			"../../../../runtime/core/dist/bindle-queue-host.js",
			import.meta.url,
		),
	);
	const localQueueHost = fileURLToPath(
		new URL(
			"../../../../runtime/core/dist/durable-queue-host.js",
			import.meta.url,
		),
	);
	const remoteQueueHost = fileURLToPath(
		new URL(
			"../../../../runtime/core/dist/remote-durable-queue-host.js",
			import.meta.url,
		),
	);
	const compositionSource = fileURLToPath(
		new URL("../src/rivet-bindle-messaging.ts", import.meta.url),
	);
	const boundedArray = fileURLToPath(
		new URL("../src/rivet-bounded-array.ts", import.meta.url),
	);
	const documentSources = [
		"../../../runtime/rivet/dist/document-actor.js",
		"../../../runtime/rivet/dist/document-client.js",
		"../src/rivet-http-document.ts",
		"../src/rivet-kv-record.ts",
		"../src/rivet-bucket-record.ts",
		"../../../../runtime/core/dist/bindle-bucket-grants.js",
		"../../../../runtime/core/dist/bindle-bucket-host.js",
		"../../../../runtime/core/dist/bindle-async-component.js",
		"../../../../runtime/core/dist/bindle-kv-grants.js",
		"../../../../runtime/core/dist/bindle-kv-host.js",
		"../../../../runtime/core/dist/bindle-resource-grants.js",
		"../src/rivet-kv.ts",
		"../src/rivet-kv-runtime.ts",
		"../src/rivet-kv-protocol.ts",
		"../src/rivet-kv-boundary.ts",
	].map((path) => fileURLToPath(new URL(path, import.meta.url)));
	for (const path of [
		"../../../../data/core/dist/",
		"../../../../data/sqlite/dist/",
	]) {
		const directory = fileURLToPath(new URL(path, import.meta.url));
		for (const name of readdirSync(directory)
			.filter((name) => name.endsWith(".js"))
			.sort())
			documentSources.push(join(directory, name));
	}
	const hashSources = () => {
		const hash = createHash("sha256");
		for (const path of [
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
			...documentSources,
		]) {
			const bytes = readFileSync(path);
			hash.update(`${bytes.length}:`);
			hash.update(bytes);
		}
		return `sha256:${hash.digest("hex")}`;
	};
	const sourceDigest = hashSources();
	let poolMain;
	const poolHost = {
		deployExternal: ({ main: selected }) =>
			Effect.sync(() => {
				poolMain = selected;
			}),
		deployCrate: () => Effect.void,
	};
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
				environmentDigest: bus.semanticDigest,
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
		verifyPool: ({ documentBindings, kvBindings, bucketBindings }) =>
			documentBindings.length ===
				(process.env.HOBO_TEST_DATA === "no" ? 0 : 1) &&
			(process.env.HOBO_TEST_DATA === "no" ||
				documentBindings[0]?.document === document) &&
			kvBindings.length === (kvBinding ? 1 : 0) &&
			(!kvBinding ||
				(kvBindings[0] === kvBinding && kvBinding.storage === kvActor)) &&
			bucketBindings.length === (bucketBinding ? 1 : 0) &&
			(!bucketBinding ||
				(bucketBindings[0] === bucketBinding &&
					bucketBinding.storage === bucketActor)),
	});
	if (
		(mappers.topic !== undefined) !== (process.env.HOBO_TEST_TOPIC === "yes") ||
		(mappers.queue !== undefined) !== (process.env.HOBO_TEST_QUEUE === "yes") ||
		(mappers.data !== undefined) !== (process.env.HOBO_TEST_DATA !== "no") ||
		(mappers.kv !== undefined) !== (process.env.HOBO_TEST_KV === "yes") ||
		(mappers.bucket !== undefined) !== (process.env.HOBO_TEST_BUCKET === "yes")
	)
		throw new Error("reported mappers do not match the captured dependencies");
	const providers = Layer.effect(
		Providers,
		Provider.collection([DurableObjectResource]),
	).pipe(
		Layer.provide(
			Provider.succeed(DurableObjectResource, {
				reconcile: () =>
					Effect.succeed({
						name: "web",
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
		mapBindleToAlchemy(deployed, mappers, {
			assessRequirements: () => ({ status: "supported" }),
		}).pipe(Effect.map(() => ({}))),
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
					resourceId: "web",
					resourceType: "Rivet.DurableObject",
					bindleName: "shop",
					applicationName: "web",
					sourceKind: "rivet-http",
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
					resourceId: "web",
					resourceType: "Rivet.DurableObject",
					providerId: "rivet",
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
		provider: "rivet",
		driver: "external",
		action: "apply",
		stackName: "Topic",
	});
	if (plan.changes !== 1 || poolMain !== main)
		throw new Error("Alchemy selected the wrong pool main");

	const bundleDirectory = join(process.cwd(), "pool");
	await mkdir(bundleDirectory);
	await symlink(
		fileURLToPath(new URL("../node_modules", import.meta.url)),
		join(bundleDirectory, "node_modules"),
		process.platform === "win32" ? "junction" : "dir",
	);
	const bundle = (input, entryFileNames) =>
		Effect.runPromise(
			Bundle.build(
				{
					input,
					platform: "node",
					external: ["rivetkit", /^rivetkit\//, /^@rivetkit\/(?!effect(\/|$))/],
					resolve: { conditionNames: [...Bundle.NODE_CONDITION_NAMES] },
					plugins: [],
				},
				{
					dir: bundleDirectory,
					format: "esm",
					entryFileNames,
					codeSplitting: false,
				},
			),
		);
	const runnerEnv = {
		PATH: process.env.PATH,
		NODE_ENV: "test",
		RIVET_ENDPOINT: publicUrl,
		RIVET_POOL: "default",
		HOBO_TEST_TOPIC_EXPIRY: process.env.HOBO_TEST_TOPIC_EXPIRY,
		HOBO_TEST_APP_KIND: process.env.HOBO_TEST_APP_KIND,
		HOBO_TEST_QUEUE: process.env.HOBO_TEST_QUEUE,
		HOBO_TEST_TOPIC: process.env.HOBO_TEST_TOPIC,
		HOBO_TEST_KV: process.env.HOBO_TEST_KV,
		HOBO_TEST_BUCKET: process.env.HOBO_TEST_BUCKET,
		HOBO_TEST_DATA: process.env.HOBO_TEST_DATA,
	};
	await bundle(poolMain, "node.mjs");
	runner = spawn(process.execPath, [join(bundleDirectory, "node.mjs")], {
		env: runnerEnv,
		stdio: ["ignore", "pipe", "pipe"],
	});
	runnerDone = once(runner, "exit");
	let announceReady;
	const readySignal = new Promise((resolve) => {
		announceReady = resolve;
	});
	for (const output of [runner.stdout, runner.stderr])
		output.on("data", (chunk) => {
			runnerLog = (runnerLog + chunk).slice(-12000);
			if (runnerLog.includes("rivet-composed-pool-ready")) announceReady();
		});
	let readyTimer;
	try {
		await Promise.race([
			readySignal,
			runnerDone.then(() => {
				throw new Error("Rivet topic pool exited before readiness");
			}),
			new Promise((_, reject) => {
				readyTimer = setTimeout(
					() => reject(new Error("Rivet topic pool startup timed out")),
					30_000,
				);
			}),
		]);
	} finally {
		clearTimeout(readyTimer);
	}
	client = createClient({
		endpoint: publicUrl,
		token,
		disableMetadataLookup: true,
	});
	if (process.env.HOBO_TEST_DATA !== "no") {
		const docHandle = client.documents.getOrCreate(["tenant-a", "documents"]);
		const docTransport = {
			get: (key) => docHandle.get(key),
			insert: (key, value) => docHandle.insert(key, value),
			transact: (changes) => docHandle.transact(changes),
		};
		const docClient = createRivetDocumentClient({
			actorName: "documents",
			actorId: "doc-1",
			actorKey: ["tenant-a", "documents"],
			semanticDigest: document.semanticDigest,
			transport: docTransport,
			maxInFlight: 2,
			timeoutMs: 5000,
			verify: (claim) => claim.transport === docTransport,
		});
		await createAtomicDocumentEngine(docClient).datasets.ensureDataset(schema);
	}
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
		first.tag !==
			(process.env.HOBO_TEST_TOPIC === "yes"
				? "committed"
				: "not-configured") ||
		first.queueTag !==
			(process.env.HOBO_TEST_QUEUE === "yes"
				? "committed"
				: "not-configured") ||
		first.record !==
			(process.env.HOBO_TEST_DATA === "no" ? "not-configured" : "order-1") ||
		first.kvValue !==
			(process.env.HOBO_TEST_KV === "yes" ? "hello" : "not-configured") ||
		first.bucketValue !==
			(process.env.HOBO_TEST_BUCKET === "yes" ? "picture" : "not-configured") ||
		first.messageId !==
			(process.env.HOBO_TEST_TOPIC === "yes" ? "order-1" : null) ||
		JSON.stringify(second) !== JSON.stringify(first)
	)
		throw new Error(
			`scoped topic application failed: ${JSON.stringify({ first, second, deniedStatus: denied.status })}`,
		);
	process.stdout.write("rivet-composed-live-ok");
} catch (error) {
	process.stderr.write(
		`Rivet engine log:\n${engineLog}\nRivet pool log:\n${runnerLog}\n`,
	);
	throw error;
} finally {
	if (client) await client.dispose();
	if (runner && runner.exitCode === null && runner.signalCode === null)
		runner.kill("SIGTERM");
	if (runnerDone) {
		const timer = setTimeout(() => runner.kill("SIGKILL"), 5000);
		await runnerDone;
		clearTimeout(timer);
	}
	if (engine.exitCode === null && engine.signalCode === null)
		engine.kill("SIGTERM");
	const timer = setTimeout(() => engine.kill("SIGKILL"), 5000);
	await engineDone;
	clearTimeout(timer);
}
