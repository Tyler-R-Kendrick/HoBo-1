import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DurableObjectResource, Providers } from "@alchemy.run/rivet";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy/bindle";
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
import { bindle } from "../../../../core/bindles/src/bindle.ts";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.ts";
import { createRivetHttpWitQueueMappers } from "../src/rivet-http-wit-queue-mapper.ts";
import {
	application,
	jobs,
	registry,
} from "./fixtures/rivet-http-queue-definition.mjs";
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
		new URL("./fixtures/rivet-http-queue-main.mjs", import.meta.url),
	);
	const definition = fileURLToPath(
		new URL("./fixtures/rivet-http-queue-definition.mjs", import.meta.url),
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
		resourceName: "web",
		kind: "web",
		actorName: "web",
		sourceDigest,
		sourceFence: {
			sourceDigest,
			environmentDigest: jobs.semanticDigest,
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
	};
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
	const mappers = createRivetHttpWitQueueMappers({
		bindleName: "queue-app",
		application,
		source,
		poolDigest: `sha256:${"b".repeat(64)}`,
		isolationDigest: `sha256:${"c".repeat(64)}`,
		poolHost,
		verifyPool: () => true,
	});
	const definitionGraph = bindle("queue-app", (b) => {
		const jobsQueue = b.queue().allow("enqueue");
		return {
			jobs: jobsQueue,
			web: b
				.web(application.http.entrypoint)
				.with(sessionReplay({ enabled: false }))
				.dependsOn(jobsQueue),
		};
	});
	const stack = Stack(
		"Queue",
		{ providers, state: inMemoryState() },
		mapBindleToAlchemy(definitionGraph, mappers, {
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
			environmentDigest: jobs.semanticDigest,
			sourceRequirements: [
				{
					resourceId: "web",
					resourceType: "Rivet.DurableObject",
					bindleName: "queue-app",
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
			stackName: "Queue",
			stage: "test",
			programResourceId: "queue",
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
	runner = launch(runnerEnv, "rivet-http-queue-pool-ready", "queue");
	await runner.waitForReady();
	client = createClient({
		endpoint: publicUrl,
		token,
		disableMetadataLookup: true,
	});
	const web = client.web.getOrCreate(["tenant-a"]);
	const first = await web.fetch("/");
	const firstReceipt = await first.json();
	const second = await web.fetch("/");
	const replay = await second.json();
	if (
		first.status !== 200 ||
		firstReceipt.tag !== "committed" ||
		JSON.stringify(firstReceipt) !== JSON.stringify(replay)
	)
		throw new Error("HTTP queue enqueue or replay failed");
	const denied = await client.web.getOrCreate(["tenant-b"]).fetch("/");
	if (denied.status !== 403) throw new Error("wrong HTTP actor scope accepted");
	process.stdout.write("rivet-http-queue-alchemy-live-ok");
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
