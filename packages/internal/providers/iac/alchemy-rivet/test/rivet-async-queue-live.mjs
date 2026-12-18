import { execFile } from "node:child_process";
import { createHash, createSecretKey } from "node:crypto";
import { createRequire } from "node:module";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";
import { promisify } from "node:util";
import {
	Cluster,
	DurableObjectResource,
	Pool,
	Providers,
} from "@alchemy.run/rivet";
import { PoolHost } from "@alchemy.run/rivet/Host";
import {
	alchemyTarget,
	createAlchemyIacProvider,
} from "@hobo/iac-alchemy/provider";
import { inMemoryState, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import * as Redacted from "effect/Redacted";
import { createClient } from "rivetkit/client";
import {
	createRivetAsyncQueueClient,
	rivetAsyncQueueResource,
} from "../src/rivet-queue.ts";
import { jobs, registry } from "./fixtures/rivet-async-queue-definition.mjs";
import { testStateOwnership } from "./route-fixture.ts";
import {
	digestPoolSources,
	preparePoolBundle,
} from "./support/pool-fixture.js";
import { startFixtureEngine } from "./support/rivet-test-engine.js";
import { waitForHttpReady } from "./wait-for-http-ready.mts";

const require = createRequire(import.meta.url);

const { makePoolLayer } = await import(
	pathToFileURL(
		join(
			dirname(require.resolve("@alchemy.run/rivet/package.json")),
			"lib/internal/PoolHost.js",
		),
	).href
);

const token = "local-test-token";
const engine = await startFixtureEngine(token, 0);
const publicUrl = engine.endpoint;

let runner;

let client;
try {
	await waitForHttpReady(publicUrl, engine.child);

	const asset = (path) => fileURLToPath(new URL(path, import.meta.url));
	const main = fileURLToPath(
		new URL("./fixtures/rivet-async-queue-main.mjs", import.meta.url),
	);
	const definition = fileURLToPath(
		new URL("./fixtures/rivet-async-queue-definition.mjs", import.meta.url),
	);
	const runtime = fileURLToPath(
		new URL("../src/rivet-queue-runtime.ts", import.meta.url),
	);
	const stream = fileURLToPath(
		new URL("../src/rivet-queue-stream.ts", import.meta.url),
	);
	const hashSources = () =>
		digestPoolSources([main, definition, runtime, stream]);
	const sourceDigest = hashSources();
	let poolProgram;
	const source = {
		main,
		resourceName: "jobs",
		bindleName: "queue-app",
		sourceDigest,
		sourceFence: {
			sourceDigest,
			environmentDigest: `sha256:${"d".repeat(64)}`,
			proofRef: "host:source",
			verify: () => hashSources() === sourceDigest,
		},
		poolDigest: `sha256:${"b".repeat(64)}`,
		isolationDigest: `sha256:${"c".repeat(64)}`,
		registry,
		binding: jobs,
		verifySource: (claim) =>
			claim.main === main &&
			claim.registry === registry &&
			claim.binding === jobs &&
			hashSources() === sourceDigest,
	};

	const providers = Layer.effect(
		Providers,
		Provider.collection([DurableObjectResource, Pool]),
	).pipe(
		Layer.provide(
			Layer.merge(
				Provider.succeed(DurableObjectResource, {
					reconcile: () =>
						Effect.succeed({
							name: "jobs",
							pool: "pool",
							endpoint: publicUrl,
							namespace: "test",
							token: undefined,
						}),
					delete: () => Effect.void,
				}),
				Provider.succeed(Pool, {
					reconcile: () =>
						Effect.succeed({
							name: "default",
							namespace: "default",
							endpoint: publicUrl,
							drainOnVersionUpgrade: false,
							actorEvictionDelay: 0,
							actorEvictionPeriod: 0,
							actorEvictionRate: 1,
							durableObjects: [],
							env: {},
						}),
					delete: () => Effect.void,
				}),
			),
		),
	);
	const realPool = makePoolLayer({
		label: "test pool",
		id: "pool",
		settings: { name: "default" },
		expected: "local test",
		network: () => ({}),
		nodes: ({ program }) =>
			Effect.sync(() => {
				poolProgram = program;
			}),
	}).pipe(
		Layer.provide(
			Layer.succeed(Cluster, {
				endpoint: publicUrl,
				token: Redacted.make(token),
				namespace: "default",
			}),
		),
	);
	const stack = Stack(
		"Queue",
		{
			providers: Layer.provideMerge(realPool, providers),
			state: inMemoryState(),
		},
		Effect.gen(function* () {
			const poolHost = yield* PoolHost;
			yield* rivetAsyncQueueResource({ ...source, poolHost });
			return {};
		}),
	);
	process.env.ALCHEMY_HOME = join(process.cwd(), "auth");
	const provider = createAlchemyIacProvider({
		stateOwnership: testStateOwnership,
		stack,
		runtimeLayer: Alchemist.layer(),
		runtimeDirectory: process.cwd(),
		composite: {
			secretFingerprint: {
				key: createSecretKey(Buffer.alloc(32, 23)),
				epoch: "test-epoch",
				proofRef: "test-key",
				verify: () => true,
			},
			proofRef: "host:source",
			environmentDigest: `sha256:${"d".repeat(64)}`,
			sourceRequirements: [
				{
					resourceId: "jobs",
					resourceType: "Rivet.DurableObject",
					bindleName: "queue-app",
					applicationName: "jobs",
					sourceKind: "rivet-async-queue",
					sourcePath: main,
				},
			],
			verifyEnvironment: () => true,
			bindingFinancialCoverage: {
				declare: (binding) => ({ ...binding, coverage: "included" }),
				verify: ({ ownerId, bindingId, action, coverage }) =>
					action === "create" &&
					coverage === "included" &&
					((ownerId === "jobs" && bindingId === "Pool") ||
						(ownerId === "pool" && bindingId === "jobs")),
			},
			verifyPlan: ({ sourceClaims, bindingCoverage }) =>
				sourceClaims.length === 1 &&
				sourceClaims[0]?.sourcePath === main &&
				bindingCoverage.length === 2,
		},
		target: alchemyTarget({
			targetId: "yard",
			tenantId: "tenant",
			stackName: "Queue",
			stage: "test",
			programResourceId: "queue",
			sourceDigest,
			inventoryEvidenceRef: "inventory:1",
			resources: [
				{
					resourceId: "jobs",
					resourceType: "Rivet.DurableObject",
					providerId: "fixture-host",
					providerAccountRef: "account",
					productId: "actor",
				},
				{
					resourceId: "pool",
					resourceType: "Rivet.Pool",
					providerId: "fixture-host",
					providerAccountRef: "account",
					productId: "pool",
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
		programId: "queue",
		deploymentId: "d",
		resourceId: "queue",
		provider: "fixture-host",
		driver: "external",
		action: "apply",
		stackName: "Queue",
	});
	if (plan.changes !== 2 || poolProgram?.main !== main)
		throw new Error("Alchemy selected the wrong pool main");

	const { bundle, launch, bundleDirectory } = await preparePoolBundle();
	const runnerEnv = {
		PATH: process.env.PATH,
		NODE_ENV: "test",
		NODE_OPTIONS: "--v8-pool-size=1",
		UV_THREADPOOL_SIZE: "1",
		RIVET_ENDPOINT: publicUrl,
		RIVET_TOKEN: token,
		RIVET_POOL: "default",
	};
	const noStart = asset("./fixtures/rivet-async-queue-no-start.mjs");
	await bundle(noStart, "no-start.mjs");
	const negative = await promisify(execFile)(
		process.execPath,
		[join(bundleDirectory, "no-start.mjs")],
		{ env: runnerEnv, timeout: 5000, maxBuffer: 128 * 1024 },
	);
	if (
		!negative.stdout.includes("rivet-queue-created-only") ||
		negative.stdout.includes("rivet-queue-pool-ready")
	)
		throw new Error("a constructed registry unexpectedly started");
	await bundle(poolProgram.main, "node.mjs");
	runner = launch(runnerEnv, "rivet-queue-pool-ready", "queue");
	await runner.waitForReady();
	client = createClient({
		endpoint: publicUrl,
		token,
		disableMetadataLookup: true,
	});
	const queue = client.jobs.getOrCreate(["tenant-a"]);
	const call = (path, data) =>
		queue.fetch(`/${path}`, {
			method: "POST",
			headers: { authorization: "test" },
			body: JSON.stringify(data),
		});
	const firstResponse = await call("enqueue", {
		idempotencyKey: "k",
		body: { n: 1 },
	});
	const first = await firstResponse.json();
	if (firstResponse.status !== 200)
		throw new Error(
			`Rivet queue enqueue returned ${firstResponse.status}: ${JSON.stringify(first)}`,
		);
	const retryResponse = await call("enqueue", {
		idempotencyKey: "k",
		body: { n: 1 },
	});
	const retry = await retryResponse.json();
	if (retryResponse.status !== 200)
		throw new Error(
			`Rivet queue retry returned ${retryResponse.status}: ${JSON.stringify(retry)}`,
		);
	if (first.messageId !== retry.messageId || retry.deduped !== true)
		throw new Error("Rivet queue dedup failed");
	const leased = (
		await (
			await call("dequeue", { maxMessages: 1, visibilityTimeoutMs: 60_000 })
		).json()
	).messages[0];
	if (leased.messageId !== first.messageId || leased.body.n !== 1)
		throw new Error("Rivet queue lease failed");
	if (
		(
			await call("complete", {
				messageId: leased.messageId,
				leaseId: leased.leaseId,
			})
		).status !== 200
	)
		throw new Error("Rivet queue completion failed");
	const denied = await client.jobs.getOrCreate(["tenant-b"]).fetch("/enqueue", {
		method: "POST",
		headers: { authorization: "test" },
		body: JSON.stringify({ idempotencyKey: "k", body: 1 }),
	});
	if (denied.status !== 403)
		throw new Error("Rivet queue scope authorization failed");

	const actorId = await queue.resolve();
	const fixedQueue = client.jobs.getForId(actorId);
	let observedResponse;
	let observedRequest;
	const transport = {
		scope: {
			tenantId: "tenant-a",
			instanceId: actorId,
			actorName: "jobs",
			actorKey: ["tenant-a"],
		},
		verifyDispatch(claim) {
			return (
				claim.receiver === transport &&
				claim.fetch === transport.fetch &&
				claim.scope.instanceId === actorId &&
				claim.scope.tenantId === "tenant-a" &&
				claim.scope.actorName === "jobs" &&
				claim.scope.actorKey.join("/") === "tenant-a" &&
				claim.operation === "/enqueue" &&
				claim.requestBody === '{"idempotencyKey":"client-k","body":{"n":7}}' &&
				claim.maxAttempts === 1 &&
				(claim.phase === "before" ||
					(observedRequest?.path === claim.operation &&
						observedRequest?.body === claim.requestBody &&
						observedRequest?.redirect === "error" &&
						observedResponse?.status === claim.responseStatus &&
						observedResponse?.digest === claim.responseDigest))
			);
		},
		async fetch(path, init) {
			observedRequest = { path, body: init.body, redirect: init.redirect };
			const response = await fixedQueue.fetch(path, {
				...init,
				headers: {
					...Object.fromEntries(new Headers(init.headers)),
					authorization: "test",
				},
			});
			const bytes = new Uint8Array(await response.clone().arrayBuffer());
			observedResponse = {
				status: response.status,
				digest: `sha256:${createHash("sha256").update(bytes).digest("hex")}`,
			};
			return response;
		},
		verifyResponseBounds: () => true,
	};
	const scopedClient = createRivetAsyncQueueClient(transport);
	const accepted = await scopedClient.enqueue("client-k", { n: 7 });
	if (!accepted.messageId) throw new Error("Rivet scoped client failed");
	process.stdout.write("rivet-queue-live-ok");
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
