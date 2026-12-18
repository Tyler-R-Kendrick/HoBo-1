import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DurableObjectResource, Providers } from "@alchemy.run/rivet";
import { createAtomicDocumentEngine } from "@hobo/data-core";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy/bindle";
import {
	alchemyTarget,
	createAlchemyIacProvider,
} from "@hobo/iac-alchemy/provider";
import { createRivetDocumentClient } from "@hobo/runtime-rivet";
import { inMemoryState, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { createClient } from "rivetkit/client";
import { bindle } from "../../../../core/bindles/src/bindle.ts";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.ts";
import { createRivetHttpDocumentMappers } from "../src/rivet-http-document-mapper.ts";
import {
	application,
	documents,
	registry,
	schema,
} from "./fixtures/rivet-http-document-definition.mjs";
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
		new URL("./fixtures/rivet-http-document-main.mjs", import.meta.url),
	);
	const definition = fileURLToPath(
		new URL("./fixtures/rivet-http-document-definition.mjs", import.meta.url),
	);
	const runtime = fileURLToPath(
		new URL("../../../runtime/rivet/dist/document-actor.js", import.meta.url),
	);
	const coreDirectory = fileURLToPath(
		new URL("../../../../runtime/core/dist/", import.meta.url),
	);
	const core = readdirSync(coreDirectory)
		.filter((name) => name.endsWith(".js"))
		.sort()
		.map((name) => join(coreDirectory, name));
	const dataDirectories = [
		"../../../../data/core/dist/",
		"../../../../data/sqlite/dist/",
	].map((path) => fileURLToPath(new URL(path, import.meta.url)));
	const dataSources = dataDirectories.flatMap((directory) =>
		readdirSync(directory)
			.filter((name) => name.endsWith(".js"))
			.sort()
			.map((name) => join(directory, name)),
	);
	const composition = asset("../src/rivet-http-document.ts");
	const hashSources = () =>
		digestPoolSources([
			main,
			definition,
			runtime,
			composition,
			...core,
			...dataSources,
		]);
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
			environmentDigest: documents.semanticDigest,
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
	const mappers = createRivetHttpDocumentMappers({
		bindleName: "document-app",
		application,
		source,
		poolDigest: `sha256:${"b".repeat(64)}`,
		isolationDigest: `sha256:${"c".repeat(64)}`,
		poolHost,
		verifyPool: () => true,
	});
	const definitionGraph = bindle("document-app", (b) => {
		const documentResource = b.data().allow("read", "write");
		return {
			documents: documentResource,
			web: b
				.web(application.http.entrypoint)
				.with(sessionReplay({ enabled: false }))
				.dependsOn(documentResource),
		};
	});
	const stack = Stack(
		"Documents",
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
			environmentDigest: documents.semanticDigest,
			sourceRequirements: [
				{
					resourceId: "web",
					resourceType: "Rivet.DurableObject",
					bindleName: "document-app",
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
			stackName: "Documents",
			stage: "test",
			programResourceId: "document",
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
		programId: "document",
		deploymentId: "d",
		resourceId: "document",
		provider: "fixture-host",
		driver: "external",
		action: "apply",
		stackName: "Documents",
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
	runner = launch(runnerEnv, "rivet-http-document-pool-ready", "document");
	await runner.waitForReady();
	client = createClient({
		endpoint: publicUrl,
		token,
		disableMetadataLookup: true,
	});
	const handle = client.documents.getOrCreate(["tenant-a", "documents"]);
	const transport = {
		get: (key) => handle.get(key),
		insert: (key, value) => handle.insert(key, value),
		transact: (changes) => handle.transact(changes),
	};
	const executor = createRivetDocumentClient({
		actorName: "documents",
		actorId: "local-document",
		actorKey: ["tenant-a", "documents"],
		semanticDigest: documents.semanticDigest,
		transport,
		maxInFlight: 2,
		timeoutMs: 5000,
		verify: (claim) => claim.transport === transport,
	});
	await createAtomicDocumentEngine(executor).datasets.ensureDataset(schema);
	const web = client.web.getOrCreate(["tenant-a"]);
	const response = await web.fetch("/");
	const record = await response.json();
	if (response.status !== 200 || record.qty !== "3")
		throw new Error("HTTP document write or read failed");
	const denied = await client.web.getOrCreate(["tenant-b"]).fetch("/");
	if (denied.status !== 403) throw new Error("wrong HTTP actor scope accepted");
	process.stdout.write("rivet-http-document-alchemy-live-ok");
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
