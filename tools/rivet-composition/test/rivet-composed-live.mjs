import { spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { once } from "node:events";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DurableObjectResource, Providers } from "@alchemy.run/rivet";
import { createAtomicDocumentEngine } from "@hobo/data-core";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy/bindle";
import {
	alchemyTarget,
	createAlchemyIacProvider,
} from "@hobo/iac-alchemy/provider";
import { createRivetBindleMessagingMappers } from "@hobo/iac-alchemy-rivet/bindle-messaging-mapper";
import { createRivetDocumentClient } from "@hobo/runtime-rivet";
import { inMemoryState, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { createClient } from "rivetkit/client";
import { startEngine } from "./rivet-engine.mts";

const [main, executable, storageHost] = process.argv.slice(2);
if (!main || !executable) throw new Error("Missing Rivet pool entry or bundle");

process.env.HOBO_TEST_TOPIC_EXPIRY = String(Date.now() + 240_000);
const {
	compose,
	bus,
	document,
	kvActor,
	kvBinding,
	bucketActor,
	bucketBinding,
	schema,
	testRivetToken: token,
} = await import("./fixtures/rivet-composed-definition.mjs");
const { application, composition, deployed, registry } = compose();
const engine = process.env.HOBO_TEST_ENGINE
	? undefined
	: await startEngine(process.cwd(), token);
const publicUrl = engine?.publicUrl ?? process.env.HOBO_TEST_ENGINE;
const namespace = process.env.HOBO_TEST_NAMESPACE ?? "default";
let runner;
let runnerDone;
let runnerLog = "";
let client;
try {
	const runnerSource = fileURLToPath(
		new URL("./fixtures/rivet-composed-main.mjs", import.meta.url),
	);
	const definition = fileURLToPath(
		new URL("./fixtures/rivet-composed-definition.mjs", import.meta.url),
	);
	const runtime = fileURLToPath(
		new URL(
			"../../../packages/internal/providers/runtime/rivet/dist/durable-topic-actor.js",
			import.meta.url,
		),
	);
	const journal = fileURLToPath(
		new URL(
			"../../../packages/internal/runtime/core/dist/durable-topic-journal.js",
			import.meta.url,
		),
	);
	const reducer = fileURLToPath(
		new URL(
			"../../../packages/internal/runtime/core/dist/durable-topic-reducer.js",
			import.meta.url,
		),
	);
	const synchronousResult = fileURLToPath(
		new URL(
			"../../../packages/internal/runtime/core/dist/synchronous-result.js",
			import.meta.url,
		),
	);
	const topicLog = fileURLToPath(
		new URL(
			"../../../packages/internal/providers/runtime/rivet/dist/durable-topic-log.js",
			import.meta.url,
		),
	);
	const actorSynchronousResult = fileURLToPath(
		new URL(
			"../../../packages/internal/providers/runtime/rivet/dist/synchronous-result.js",
			import.meta.url,
		),
	);
	const queueRuntime = fileURLToPath(
		new URL(
			"../../../packages/internal/providers/runtime/rivet/dist/durable-queue-actor.js",
			import.meta.url,
		),
	);
	const queueHost = fileURLToPath(
		new URL(
			"../../../packages/internal/runtime/core/dist/bindle-queue-host.js",
			import.meta.url,
		),
	);
	const localQueueHost = fileURLToPath(
		new URL(
			"../../../packages/internal/runtime/core/dist/durable-queue-host.js",
			import.meta.url,
		),
	);
	const remoteQueueHost = fileURLToPath(
		new URL(
			"../../../packages/internal/runtime/core/dist/remote-durable-queue-host.js",
			import.meta.url,
		),
	);
	const compositionSource = fileURLToPath(
		new URL(
			"../../../packages/internal/providers/iac/alchemy-rivet/dist/rivet-bindle-messaging.js",
			import.meta.url,
		),
	);
	const boundedArray = fileURLToPath(
		new URL(
			"../../../packages/internal/providers/iac/alchemy-rivet/dist/rivet-bounded-array.js",
			import.meta.url,
		),
	);
	const documentSources = [
		"../../../packages/internal/providers/runtime/rivet/dist/document-actor.js",
		"../../../packages/internal/providers/runtime/rivet/dist/document-client.js",
		"../../../packages/internal/providers/iac/alchemy-rivet/dist/rivet-http-document.js",
		"../../../packages/internal/providers/iac/alchemy-rivet/dist/rivet-kv-record.js",
		"../../../packages/internal/providers/iac/alchemy-rivet/dist/rivet-bucket-record.js",
		"../../../packages/internal/runtime/core/dist/bindle-bucket-grants.js",
		"../../../packages/internal/runtime/core/dist/bindle-bucket-host.js",
		"../../../packages/internal/runtime/core/dist/bindle-async-component.js",
		"../../../packages/internal/runtime/core/dist/bindle-kv-grants.js",
		"../../../packages/internal/runtime/core/dist/bindle-kv-host.js",
		"../../../packages/internal/runtime/core/dist/durable-messaging-host.js",
		"../../../packages/internal/runtime/core/dist/bindle-resource-grants.js",
		"../../../packages/internal/providers/iac/alchemy-rivet/dist/rivet-kv.js",
		"../../../packages/internal/providers/iac/alchemy-rivet/dist/rivet-kv-client.js",
		"../../../packages/internal/providers/iac/alchemy-rivet/dist/rivet-topic-application.js",
		"../../../packages/internal/providers/iac/alchemy-rivet/dist/rivet-kv-runtime.js",
		"../../../packages/internal/providers/iac/alchemy-rivet/dist/rivet-kv-protocol.js",
		"../../../packages/internal/providers/iac/alchemy-rivet/dist/rivet-kv-boundary.js",
	].map((path) => fileURLToPath(new URL(path, import.meta.url)));
	if (process.env.HOBO_TEST_COMPONENT_DIR) {
		const collect = (directory) => {
			const entries = readdirSync(directory, { withFileTypes: true });
			entries.sort((left, right) =>
				left.name < right.name ? -1 : left.name > right.name ? 1 : 0,
			);
			for (const entry of entries) {
				const path = join(directory, entry.name);
				if (entry.isDirectory()) collect(path);
				else if (entry.isFile()) documentSources.push(path);
				else throw new Error("component contains an unsupported entry");
			}
		};
		if (!storageHost) throw new Error("Missing Rivet storage host");
		documentSources.push(storageHost);
		collect(process.env.HOBO_TEST_COMPONENT_DIR);
	}
	for (const path of [
		"../../../packages/internal/data/core/dist/",
		"../../../packages/internal/data/sqlite/dist/",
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
			runnerSource,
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
		stateOwnership: {
			backendRef: "test:state",
			ownershipEpoch: "test:epoch",
			verify: () => true,
		},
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
	if (plan.changes !== 1 || poolMain !== main)
		throw new Error("Alchemy selected the wrong pool main");

	if (!engine) {
		for (let attempt = 0; ; attempt++) {
			const response = await fetch(`${publicUrl}/namespaces`, {
				method: "POST",
				headers: {
					Authorization: `Bearer ${token}`,
					"Content-Type": "application/json",
				},
				body: JSON.stringify({ name: namespace }),
				signal: AbortSignal.timeout(5000),
			});
			const result = await response.json();
			if (response.ok) break;
			if (result.code !== "overloaded" || attempt >= 25)
				throw new Error(JSON.stringify(result));
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
	}
	const runnerEnv = {
		PATH: process.env.PATH,
		NODE_ENV: "test",
		NODE_COMPILE_CACHE: process.env.NODE_COMPILE_CACHE,
		RIVET_ENDPOINT: publicUrl,
		HOBO_TEST_NAMESPACE: namespace,
		RIVET_POOL: "default",
		HOBO_TEST_TOPIC_EXPIRY: process.env.HOBO_TEST_TOPIC_EXPIRY,
		HOBO_TEST_APP_KIND: process.env.HOBO_TEST_APP_KIND,
		HOBO_TEST_QUEUE: process.env.HOBO_TEST_QUEUE,
		HOBO_TEST_TOPIC: process.env.HOBO_TEST_TOPIC,
		HOBO_TEST_KV: process.env.HOBO_TEST_KV,
		HOBO_TEST_BUCKET: process.env.HOBO_TEST_BUCKET,
		HOBO_TEST_DATA: process.env.HOBO_TEST_DATA,
		HOBO_TEST_COMPONENT_DIR: process.env.HOBO_TEST_COMPONENT_DIR,
		HOBO_TEST_COMPONENT_DIGEST: process.env.HOBO_TEST_COMPONENT_DIGEST,
		TMPDIR: process.env.TMPDIR,
	};
	runner = spawn(
		process.execPath,
		["--experimental-wasm-stack-switching", executable],
		{
			env: runnerEnv,
			stdio: ["ignore", "pipe", "pipe"],
		},
	);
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
		namespace,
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
		first.componentValue !==
			(process.env.HOBO_TEST_COMPONENT_DIR
				? "ok:ok:7:4:available:available:committed:committed"
				: "not-configured") ||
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
		`Rivet engine log:\n${engine?.log() ?? ""}\nRivet pool log:\n${runnerLog}\n`,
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
	await engine?.close();
}
