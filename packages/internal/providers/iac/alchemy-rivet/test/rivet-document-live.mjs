import { readdirSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { DurableObjectResource, Providers } from "@alchemy.run/rivet";
import {
	createAtomicDocumentEngine,
	encodeRecordKey,
	parseCanonicalRecord,
	parseDatasetSchema,
	upsertMutation,
} from "@hobo/data-core";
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
import { createRivetDocumentMapper } from "../src/index.ts";
import { documents, registry } from "./fixtures/rivet-document-definition.mjs";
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
		new URL("./fixtures/rivet-document-main.mjs", import.meta.url),
	);
	const definition = fileURLToPath(
		new URL("./fixtures/rivet-document-definition.mjs", import.meta.url),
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
	const hashSources = () =>
		digestPoolSources([main, definition, runtime, ...core, ...dataSources]);
	const sourceDigest = hashSources();
	const pool = capturePoolHost();
	const poolHost = pool.host;
	const source = {
		main,
		resourceName: "documents",
		bindleName: "document-app",
		sourceDigest,
		sourceFence: {
			sourceDigest,
			environmentDigest: documents.semanticDigest,
			proofRef: "host:source",
			verify: () => hashSources() === sourceDigest,
		},
		poolDigest: `sha256:${"b".repeat(64)}`,
		isolationDigest: `sha256:${"c".repeat(64)}`,
		poolHost,
		registry,
		binding: documents,
		verifySource: (claim) =>
			claim.main === main &&
			claim.registry === registry &&
			claim.binding === documents &&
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
						name: "documents",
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
		"Documents",
		{ providers, state: inMemoryState() },
		mapBindleToAlchemy(
			bindle("document-app", (b) => ({
				documents: b.data().allow("read", "write"),
			})),
			{ data: createRivetDocumentMapper(source) },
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
			environmentDigest: documents.semanticDigest,
			sourceRequirements: [
				{
					resourceId: "documents",
					resourceType: "Rivet.DurableObject",
					bindleName: "document-app",
					applicationName: "documents",
					sourceKind: "rivet-document",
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
					resourceId: "documents",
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
	runner = launch(runnerEnv, "rivet-document-pool-ready", "document");
	await runner.waitForReady();
	client = createClient({
		endpoint: publicUrl,
		token,
		disableMetadataLookup: true,
	});
	const actor = client.documents.getOrCreate(["tenant-a"]);
	const transport = {
		get: (key) => actor.get(key),
		insert: (key, value) => actor.insert(key, value),
		transact: (changes) => actor.transact(changes),
	};
	const executor = createRivetDocumentClient({
		actorName: "documents",
		actorId: "local-document",
		actorKey: ["tenant-a"],
		semanticDigest: documents.semanticDigest,
		transport,
		maxInFlight: 2,
		timeoutMs: 5000,
		verify: (claim) =>
			claim.transport === transport && claim.actorKey.join("/") === "tenant-a",
	});
	const data = createAtomicDocumentEngine(executor);
	const schema = parseDatasetSchema({
		name: "orders",
		version: 1,
		fields: [
			{ name: "id", type: "string", nullable: false },
			{ name: "qty", type: "int64", nullable: false },
		],
		keyFields: ["id"],
		open: false,
	});
	await data.datasets.ensureDataset(schema);
	const record = parseCanonicalRecord(schema, { id: "one", qty: "3" });
	const key = encodeRecordKey(schema, record);
	await data.records.write({
		dataset: "orders",
		mutations: [upsertMutation("tenant-a", key, record)],
	});
	if (
		(await data.records.read({ dataset: "orders", tenant: "tenant-a", key }))
			?.qty !== "3"
	)
		throw new Error("document engine round trip failed");
	if (
		(await data.records.read({
			dataset: "orders",
			tenant: "tenant-b",
			key,
		})) !== undefined
	)
		throw new Error("document tenant isolation failed");
	const denied = client.documents.getOrCreate(["tenant-b"]);
	let rejected = false;
	try {
		await denied.get("key");
	} catch {
		rejected = true;
	}
	if (!rejected) throw new Error("wrong actor scope accepted");
	process.stdout.write("rivet-document-live-ok");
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
