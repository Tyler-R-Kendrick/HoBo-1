import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DurableObjectResource, Providers } from "@alchemy.run/rivet";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy/bindle";
import {
	alchemyTarget,
	createAlchemyIacProvider,
} from "@hobo/iac-alchemy/provider";
import { createRemoteDurableQueueWitHost } from "@hobo/runtime-core/remote-durable-queue-host";
import { inMemoryState, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { createClient } from "rivetkit/client";
import { bindle } from "../../../../core/bindles/src/bindle.ts";
import { createRivetDurableQueueMapper } from "../src/index.ts";
import { jobs, registry } from "./fixtures/rivet-queue-definition.mjs";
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
	const main = fileURLToPath(
		new URL("./fixtures/rivet-queue-main.mjs", import.meta.url),
	);
	const definition = fileURLToPath(
		new URL("./fixtures/rivet-queue-definition.mjs", import.meta.url),
	);
	const runtime = fileURLToPath(
		new URL(
			"../../../runtime/rivet/dist/durable-queue-actor.js",
			import.meta.url,
		),
	);
	const coreDirectory = fileURLToPath(
		new URL("../../../../runtime/core/dist/", import.meta.url),
	);
	const core = readdirSync(coreDirectory)
		.filter((name) => name.endsWith(".js"))
		.sort()
		.map((name) => join(coreDirectory, name));
	const hashSources = () =>
		digestPoolSources([main, definition, runtime, ...core]);
	const sourceDigest = hashSources();
	const pool = capturePoolHost();
	const poolHost = pool.host;
	const source = {
		main,
		resourceName: "jobs",
		bindleName: "queue-app",
		sourceDigest,
		sourceFence: {
			sourceDigest,
			environmentDigest: jobs.semanticDigest,
			proofRef: "host:source",
			verify: () => hashSources() === sourceDigest,
		},
		poolDigest: `sha256:${"b".repeat(64)}`,
		isolationDigest: `sha256:${"c".repeat(64)}`,
		poolHost,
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
		Provider.collection([DurableObjectResource]),
	).pipe(
		Layer.provide(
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
		),
	);
	const stack = Stack(
		"Queue",
		{ providers, state: inMemoryState() },
		mapBindleToAlchemy(
			bindle("queue-app", (b) => ({
				jobs: b.queue().allow("enqueue", "dequeue"),
			})),
			{ queue: createRivetDurableQueueMapper(source) },
			{ assessRequirements: () => ({ status: "supported" }) },
		).pipe(Effect.map(() => ({}))),
	);
	process.env.ALCHEMY_HOME = join(process.cwd(), "auth");
	const provider = createAlchemyIacProvider({
		stateOwnership: testStateOwnership,
		stack,
		runtimeLayer: Alchemist.layer(),
		runtimeDirectory: process.cwd(),
		composite: {
			proofRef: "host:source",
			environmentDigest: jobs.semanticDigest,
			sourceRequirements: [
				{
					resourceId: "jobs",
					resourceType: "Rivet.DurableObject",
					bindleName: "queue-app",
					applicationName: "jobs",
					sourceKind: "rivet-wit-queue",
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
	runner = launch(runnerEnv, "rivet-queue-pool-ready", "queue");
	await runner.waitForReady();
	client = createClient({
		endpoint: publicUrl,
		token,
		disableMetadataLookup: true,
	});
	const actor = createRemoteDurableQueueWitHost(
		client.jobs.getOrCreate(["tenant-a"]),
		{
			limits: jobs.limits,
			now: Date.now,
			maxInFlight: 2,
			timeoutMs: 5000,
			authorize: () => true,
		},
	);
	const expiresAtMs = Date.now() + 60_000;
	const op = (n) => ({
		id: `v1.${expiresAtMs}.${String(n).padStart(16, "0")}`,
		expiresAtMs: BigInt(expiresAtMs),
	});
	const enqueue = {
		operation: op(1),
		message: {
			idempotencyKey: "job",
			body: new Uint8Array([0, 255, 7]),
			attributes: [{ key: "kind", value: "example" }],
		},
	};
	const first = await actor.enqueue(enqueue);
	const replay = await actor.enqueue(enqueue);
	if (
		first.tag !== "committed" ||
		JSON.stringify(first) !== JSON.stringify(replay)
	)
		throw new Error("queue enqueue or replay failed");
	const request = {
		operation: op(2),
		maxMessages: 1,
		visibilityTimeoutMs: 10_000n,
	};
	const result = await actor.dequeue(request);
	if (
		result.tag !== "committed" ||
		result.val.length !== 1 ||
		!(result.val[0].body instanceof Uint8Array) ||
		JSON.stringify(Array.from(result.val[0].body)) !== "[0,255,7]" ||
		result.val[0].attributes[0]?.value !== "example"
	)
		throw new Error("queue delivery mismatch");
	const repeated = await actor.dequeue(request);
	if (
		repeated.tag !== "committed" ||
		repeated.val[0].leaseId !== result.val[0].leaseId
	)
		throw new Error("queue delivery replay failed");
	const denied = client.jobs.getOrCreate(["tenant-b"]);
	if ((await denied.enqueue(enqueue)).tag !== "unknown")
		throw new Error("wrong actor scope accepted");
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
