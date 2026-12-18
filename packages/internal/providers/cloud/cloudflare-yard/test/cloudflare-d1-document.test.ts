import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { Database } from "@alchemy.run/cloudflare/D1/Database";
import {
	AtomicDocumentOutcomeUnknown,
	createAtomicDocumentEngine,
	DocumentRecordAccessDenied,
	encodeRecordKey,
	parseCanonicalRecord,
	parseDatasetSchema,
	runEngineConformance,
	upsertMutation,
} from "@hobo/data-core";
import {
	type AlchemyBindleMapping,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import * as Bundle from "alchemy/Bundle/Bundle";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import type { Miniflare } from "miniflare";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import { testStack } from "../../../../testing/conformance/test/stack-fixture.js";
import {
	cloudflareBindleMappers,
	describeCloudflarePrimitiveSupport,
} from "../src/cloudflare.js";
import {
	type CloudflareD1DocumentDatabase,
	createCloudflareD1DocumentExecutor,
	createCloudflareD1DocumentScope,
	createCloudflareD1DocumentWorkerHost,
} from "../src/cloudflare-d1-document.js";
import {
	cloudflareD1DocumentMapper,
	withCloudflareD1Document,
} from "../src/cloudflare-d1-document-mapper.js";
import {
	bindleCloudflareWorker,
	cloudflareBindings,
} from "../src/cloudflare-runtime.js";
import { application as workerApplication } from "./fixtures/cloudflare-d1-worker-document-app.js";
import { bundleWorker } from "./worker-bundle.js";
import { createWorkerd } from "./workerd.js";

async function mappedDocument() {
	const app = bindle("shop", (b) => ({
		records: b.data().allow("read", "write"),
	}));
	const program = mapBindleToAlchemy(
		withCloudflareD1Document(app, { records: true }),
		{ data: cloudflareD1DocumentMapper() },
		{ assessRequirements: () => ({ status: "supported" }) },
	);
	return Effect.runPromise(
		Effect.provideService(program, StackContext, {
			name: "shop",
			stage: "test",
			resources: {},
			bindings: {},
			actions: {},
		}) as Effect.Effect<AlchemyBindleMapping>,
	);
}

it("maps an explicitly selected document resource to one primary-read Alchemy D1 database", async () => {
	const result = await mappedDocument();
	expect(result.resources).toHaveLength(1);
	expect(result.primary.records).toMatchObject({
		Type: Database.Type,
		Props: { readReplication: { mode: "disabled" } },
	});
});

it("binds a D1 document to a request-scoped Worker application", async () => {
	const schema = parseDatasetSchema({
		name: "orders",
		version: 1,
		fields: [{ name: "id", type: "string", nullable: false }],
		keyFields: ["id"],
		open: false,
	});
	const record = parseCanonicalRecord(schema, { id: "one" });
	const key = encodeRecordKey(schema, record);
	let retained:
		| ReturnType<ReturnType<typeof cloudflareBindings>["data"]>
		| undefined;
	const app = bindle("shop", (b) => {
		const records = b.data().allow("read", "write");
		return {
			records,
			web: b
				.web((context) => async () => {
					const data = cloudflareBindings(context).data("records");
					await data.initialize();
					retained = data;
					await data.records.write({
						dataset: "orders",
						mutations: [upsertMutation("tenant-a", key, record)],
					});
					return Response.json(
						await data.records.read({
							dataset: "orders",
							tenant: "tenant-a",
							key,
						}),
					);
				})
				.with(sessionReplay({ enabled: false }))
				.dependsOn(records),
		};
	});
	const selected = withCloudflareD1Document(app, { records: true });
	expect(() => bindleCloudflareWorker(selected, "web")).toThrow(
		"explicit document host",
	);
	const simulator = createWorkerd({
		compatibilityDate: "2026-01-01",
		modules: true,
		script: "export default { fetch() { return new Response('ok'); } }",
		d1Databases: { DB: "documents", OTHER: "other" },
	});
	try {
		const database = await simulator.getD1Database("DB");
		const other = await simulator.getD1Database("OTHER");
		const executor = createCloudflareD1DocumentExecutor({
			database,
			maxInFlight: 2,
			timeoutMs: 5000,
			verify: () => true,
		});
		await executor.initialize();
		await createAtomicDocumentEngine(executor).datasets.ensureDataset(schema);
		let storageAllowed = true;
		let swapOnDisclosure = false;
		let recordChecks = 0;
		const environment = { HOBO_RESOURCE_0: database };
		const host = createCloudflareD1DocumentWorkerHost({
			maxInFlight: 2,
			timeoutMs: 5000,
			verifyStorage: (claim) => storageAllowed && claim.database === database,
			verifyRecords: (claim) => {
				if (swapOnDisclosure && ++recordChecks === 2)
					environment.HOBO_RESOURCE_0 = other;
				return (
					claim.database === database &&
					claim.request.keys.every((item) => item.tenant === "tenant-a")
				);
			},
		});
		const worker = bindleCloudflareWorker(selected, "web", host);
		const response = await worker.fetch(
			new Request("https://app.test"),
			environment,
		);
		expect(await response.json()).toEqual(record);
		await expect(
			retained?.records.read({ dataset: "orders", tenant: "tenant-a", key }),
		).rejects.toBeInstanceOf(DocumentRecordAccessDenied);
		await expect(retained?.initialize()).rejects.toBeInstanceOf(
			DocumentRecordAccessDenied,
		);
		swapOnDisclosure = true;
		await expect(
			worker.fetch(new Request("https://app.test"), environment),
		).rejects.toBeInstanceOf(AtomicDocumentOutcomeUnknown);
		swapOnDisclosure = false;
		environment.HOBO_RESOURCE_0 = database;
		storageAllowed = false;
		await expect(
			worker.fetch(new Request("https://app.test"), {
				HOBO_RESOURCE_0: database,
			}),
		).rejects.toMatchObject({ code: "INITIALIZATION_DENIED" });
		storageAllowed = true;
		await expect(
			worker.fetch(new Request("https://app.test"), { HOBO_RESOURCE_0: other }),
		).rejects.toThrow("binding_changed");
	} finally {
		await simulator.dispose();
	}
}, 120_000);

it("quarantines an asynchronous document authorizer across Worker requests", async () => {
	const simulator = createWorkerd({
		compatibilityDate: "2026-01-01",
		modules: true,
		script: "export default { fetch() { return new Response('ok'); } }",
		d1Databases: { DB: "documents" },
	});
	try {
		const database = await simulator.getD1Database("DB");
		let calls = 0;
		const options = {
			maxInFlight: 2,
			timeoutMs: 5000,
			verifyStorage: () => true,
			verifyRecords: () => true,
		};
		Object.defineProperty(options, "verifyRecords", {
			value: () => {
				calls++;
				return new Promise(() => {});
			},
		});
		const host = createCloudflareD1DocumentWorkerHost(options);
		const input = {
			database,
			bindleName: "shop",
			applicationName: "web",
			resourceName: "records",
			allow: ["read"],
			current: () => true,
		};
		const first = host.createDocumentScope(input);
		await first.initialize();
		const request = { dataset: "orders", tenant: "tenant-a", key: "one" };
		await expect(first.records.read(request)).rejects.toMatchObject({
			code: "RECORD_AUTHORIZER_UNAVAILABLE",
		});
		first.revoke();
		const second = host.createDocumentScope(input);
		await expect(second.records.read(request)).rejects.toMatchObject({
			code: "RECORD_AUTHORIZER_UNAVAILABLE",
		});
		expect(calls).toBe(1);
		second.revoke();
	} finally {
		await simulator.dispose();
	}
}, 120_000);

it("maps and runs a Worker with its Alchemy D1 document database in workerd", async () => {
	const directory = await mkdtemp(
		join(tmpdir(), "hobo-d1-document-bound-worker-"),
	);
	let simulator: Miniflare | undefined;
	try {
		const main = fileURLToPath(
			new URL(
				"./fixtures/cloudflare-d1-worker-document-app.ts",
				import.meta.url,
			),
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
							proofRef: "test:worker-document",
							verify: () => true,
						},
					}),
					data: cloudflareD1DocumentMapper(),
				},
				{ assessRequirements: () => ({ status: "supported" as const }) },
			).pipe(
				Effect.provideService(StackContext, testStack("shop")),
			) as Effect.Effect<AlchemyBindleMapping>,
		);
		const database = mapped.primary.records;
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
		const actual = await simulator.getD1Database("HOBO_RESOURCE_0");
		const executor = createCloudflareD1DocumentExecutor({
			database: actual,
			maxInFlight: 2,
			timeoutMs: 5000,
			verify: () => true,
		});
		await executor.initialize();
		const engine = createAtomicDocumentEngine(executor);
		const schema = parseDatasetSchema({
			name: "orders",
			version: 1,
			fields: [{ name: "id", type: "string", nullable: false }],
			keyFields: ["id"],
			open: false,
		});
		const record = parseCanonicalRecord(schema, { id: "one" });
		const key = encodeRecordKey(schema, record);
		await engine.datasets.ensureDataset(schema);
		await engine.records.write({
			dataset: "orders",
			mutations: [upsertMutation("tenant-a", key, record)],
		});
		expect(
			await (await simulator.dispatchFetch("http://test/")).json(),
		).toEqual(record);
		expect(
			await (await simulator.dispatchFetch("http://test/")).json(),
		).toEqual(record);
	} finally {
		await simulator?.dispose();
		await rm(directory, { recursive: true, force: true });
	}
}, 120_000);

it("reports document operations and host binding limitations to the SDK", () => {
	const [support] = describeCloudflarePrimitiveSupport(
		[{ factory: "data", allowVerbs: ["read", "write", "query", "admin"] }],
		{ data: cloudflareD1DocumentMapper() },
	);
	expect(support).toMatchObject({
		kind: "data",
		status: "partial",
		resourceTypes: ["Cloudflare.D1Database"],
		supportedOperations: ["read", "write"],
		unsupportedOperations: ["query", "admin"],
		bindsEntrypoint: false,
	});
	expect(support?.reason).toContain("application host");
	expect(support?.reason).toContain("budget admission");
});

it("runs the mapped document executor inside a D1-backed Worker", async () => {
	const directory = await mkdtemp(join(tmpdir(), "hobo-d1-document-worker-"));
	let simulator: Miniflare | undefined;
	try {
		const mapped = await mappedDocument();
		const databaseId = mapped.primary.records?.FQN;
		if (!databaseId) throw new Error("mapped D1 database missing");
		await Effect.runPromise(
			Bundle.build(
				{
					input: fileURLToPath(
						new URL(
							"./fixtures/cloudflare-d1-document-app.ts",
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
			first: "one",
			second: "two",
			denied: true,
			scoped: { id: "one" },
			outsideDenied: true,
			revoked: true,
		});
	} finally {
		await simulator?.dispose();
		await rm(directory, { recursive: true, force: true });
	}
}, 120_000);

it("runs the canonical document conformance suite against workerd D1", async () => {
	const simulator = createWorkerd({
		compatibilityDate: "2026-01-01",
		modules: true,
		script: "export default { fetch() { return new Response('ok'); } }",
		d1Databases: { DB: "documents" },
	});
	try {
		const database: CloudflareD1DocumentDatabase =
			await simulator.getD1Database("DB");
		const executor = createCloudflareD1DocumentExecutor({
			database,
			maxInFlight: 2,
			timeoutMs: 10_000,
			verify: (claim) => claim.database === database,
		});
		await expect(executor.get("missing")).rejects.toMatchObject({
			code: "INITIALIZATION_REQUIRED",
		});
		await executor.initialize();
		const report = await runEngineConformance({
			engine: { create: () => createAtomicDocumentEngine(executor) },
			now: "2026-12-02T00:00:00.000Z",
		});
		expect(report.outcome).toBe("pass");
	} finally {
		await simulator.dispose();
	}
}, 120_000);

it("rolls back a failed D1 batch and reports a lost committed reply as unknown", async () => {
	const simulator = createWorkerd({
		compatibilityDate: "2026-01-01",
		modules: true,
		script: "export default { fetch() { return new Response('ok'); } }",
		d1Databases: { DB: "documents" },
	});
	try {
		const actual: CloudflareD1DocumentDatabase =
			await simulator.getD1Database("DB");
		let fail = false;
		let lose = false;
		let revokeAfterCommit = false;
		let allowed = true;
		const database: CloudflareD1DocumentDatabase = {
			prepare: (query) => actual.prepare(query),
			async batch(statements) {
				if (fail)
					statements[statements.length - 1] = actual.prepare(
						"INSERT INTO missing_table VALUES (1)",
					);
				const result = await actual.batch(statements);
				if (lose) throw new Error("reply lost after commit");
				if (revokeAfterCommit) allowed = false;
				return result;
			},
		};
		const executor = createCloudflareD1DocumentExecutor({
			database,
			maxInFlight: 2,
			timeoutMs: 10_000,
			verify: (claim) => allowed && claim.database === database,
		});
		await executor.initialize();
		expect(await executor.insertIfAbsent("old", "before")).toBe(true);
		expect(await executor.insertIfAbsent("old", "other")).toBe(false);
		const changes = [
			{ key: "new", value: "written" },
			{ key: "old", value: undefined },
		];
		fail = true;
		await expect(executor.transact(changes)).rejects.toBeInstanceOf(
			AtomicDocumentOutcomeUnknown,
		);
		fail = false;
		expect(await executor.get("new")).toBeUndefined();
		expect(await executor.get("old")).toBe("before");
		lose = true;
		await expect(executor.transact(changes)).rejects.toBeInstanceOf(
			AtomicDocumentOutcomeUnknown,
		);
		lose = false;
		expect(await executor.get("new")).toBe("written");
		expect(await executor.get("old")).toBeUndefined();
		revokeAfterCommit = true;
		await expect(
			executor.transact([{ key: "new", value: "after-revocation" }]),
		).rejects.toBeInstanceOf(AtomicDocumentOutcomeUnknown);
		revokeAfterCommit = false;
		allowed = true;
		expect(await executor.get("new")).toBe("after-revocation");
		allowed = false;
		await expect(executor.get("new")).rejects.toMatchObject({ code: "denied" });
	} finally {
		await simulator.dispose();
	}
}, 120_000);

it("keeps initialization explicit, authorized, bounded and unknown after lost disclosure", async () => {
	const simulator = createWorkerd({
		compatibilityDate: "2026-01-01",
		modules: true,
		script: "export default { fetch() { return new Response('ok'); } }",
		d1Databases: { DB: "documents" },
	});
	try {
		const database: CloudflareD1DocumentDatabase =
			await simulator.getD1Database("DB");
		let phase: "deny" | "revoke" | "allow" = "deny";
		const executor = createCloudflareD1DocumentExecutor({
			database,
			maxInFlight: 2,
			timeoutMs: 1000,
			verify: (claim) =>
				phase === "allow" || (phase === "revoke" && claim.phase === "dispatch"),
		});
		await expect(executor.initialize()).rejects.toThrow(
			"initialization_denied",
		);
		expect(
			(
				await database
					.prepare(
						"SELECT name FROM sqlite_master WHERE name = 'hobo_documents'",
					)
					.all()
			).results,
		).toEqual([]);
		phase = "revoke";
		await expect(executor.initialize()).rejects.toBeInstanceOf(
			AtomicDocumentOutcomeUnknown,
		);
		await expect(executor.get("key")).rejects.toMatchObject({
			code: "INITIALIZATION_REQUIRED",
		});
		phase = "allow";
		await executor.initialize();
		expect(await executor.insertIfAbsent("key", "value")).toBe(true);
	} finally {
		await simulator.dispose();
	}
}, 120_000);

it("keeps a timed-out initialization occupied until the underlying request settles", async () => {
	const simulator = createWorkerd({
		compatibilityDate: "2026-01-01",
		modules: true,
		script: "export default { fetch() { return new Response('ok'); } }",
		d1Databases: { DB: "documents" },
	});
	try {
		const actual: CloudflareD1DocumentDatabase =
			await simulator.getD1Database("DB");
		let release: (() => void) | undefined;
		let hold = true;
		let completedResult:
			| Awaited<
					ReturnType<ReturnType<CloudflareD1DocumentDatabase["prepare"]>["all"]>
			  >
			| undefined;
		let settled: (() => void) | undefined;
		const completed = new Promise<void>((resolve) => {
			settled = resolve;
		});
		const database: CloudflareD1DocumentDatabase = {
			prepare(query) {
				const statement = actual.prepare(query);
				return {
					bind: (...values) => statement.bind(...values),
					async all() {
						if (completedResult) return completedResult;
						if (hold)
							await new Promise<void>((resolve) => {
								release = resolve;
							});
						const result = await statement.all();
						completedResult = result;
						settled?.();
						return result;
					},
				};
			},
			batch: (statements) => actual.batch(statements),
		};
		const executor = createCloudflareD1DocumentExecutor({
			database,
			maxInFlight: 2,
			timeoutMs: 100,
			verify: () => true,
		});
		await expect(executor.initialize()).rejects.toBeInstanceOf(
			AtomicDocumentOutcomeUnknown,
		);
		await expect(executor.initialize()).rejects.toThrow(
			"initialization_pending",
		);
		hold = false;
		if (!release) throw new Error("initialization did not start");
		release();
		await completed;
		await new Promise<void>((resolve) => setImmediate(resolve));
		await executor.initialize();
	} finally {
		await simulator.dispose();
	}
}, 120_000);

it("keeps multiple Bindle document databases and revocations independent", async () => {
	const simulator = createWorkerd({
		compatibilityDate: "2026-01-01",
		modules: true,
		script: "export default { fetch() { return new Response('ok'); } }",
		d1Databases: { FIRST: "documents-first", SECOND: "documents-second" },
	});
	try {
		const first: CloudflareD1DocumentDatabase =
			await simulator.getD1Database("FIRST");
		const second: CloudflareD1DocumentDatabase =
			await simulator.getD1Database("SECOND");
		const graph = {
			bindleName: "shop",
			applicationName: "web",
			resources: {
				web: {
					name: "web",
					kind: "web",
					declaredAllow: [],
					dependsOn: ["data", "data"],
				},
				orders: {
					name: "orders",
					kind: "data",
					declaredAllow: ["read", "write"],
					dependsOn: [],
				},
				audit: {
					name: "audit",
					kind: "data",
					declaredAllow: ["read", "write"],
					dependsOn: [],
				},
			},
			edges: [
				{ from: "web", to: "orders" },
				{ from: "web", to: "audit" },
			],
		};
		const scope = (
			resourceName: string,
			database: CloudflareD1DocumentDatabase,
		) =>
			createCloudflareD1DocumentScope({
				graph,
				resourceName,
				database,
				maxInFlight: 2,
				timeoutMs: 10_000,
				verifyStorage: (claim) => claim.database === database,
				verifyRecords: (claim) =>
					claim.database === database &&
					claim.grant.resourceName === resourceName,
			});
		const orders = scope("orders", first);
		const audit = scope("audit", second);
		const wrongDatabase = createCloudflareD1DocumentScope({
			graph,
			resourceName: "orders",
			database: second,
			maxInFlight: 2,
			timeoutMs: 10_000,
			verifyStorage: (claim) => claim.database === first,
			verifyRecords: () => true,
		});
		await expect(wrongDatabase.initialize()).rejects.toMatchObject({
			code: "INITIALIZATION_DENIED",
		});
		await Promise.all([orders.initialize(), audit.initialize()]);
		const schema = parseDatasetSchema({
			name: "events",
			version: 1,
			fields: [{ name: "id", type: "string", nullable: false }],
			keyFields: ["id"],
			open: false,
		});
		await Promise.all([
			orders.datasets.ensureDataset(schema),
			audit.datasets.ensureDataset(schema),
		]);
		const record = parseCanonicalRecord(schema, { id: "one" });
		const key = encodeRecordKey(schema, record);
		await orders.records.write({
			dataset: "events",
			mutations: [upsertMutation("tenant-a", key, record)],
		});
		expect(
			await orders.records.read({ dataset: "events", tenant: "tenant-a", key }),
		).toEqual(record);
		expect(
			await audit.records.read({ dataset: "events", tenant: "tenant-a", key }),
		).toBeUndefined();
		orders.revoke();
		await expect(
			orders.records.read({ dataset: "events", tenant: "tenant-a", key }),
		).rejects.toBeInstanceOf(DocumentRecordAccessDenied);
		await audit.records.write({
			dataset: "events",
			mutations: [upsertMutation("tenant-a", key, record)],
		});
		expect(
			await audit.records.read({ dataset: "events", tenant: "tenant-a", key }),
		).toEqual(record);
		audit.revoke();
	} finally {
		await simulator.dispose();
	}
}, 120_000);

it("quarantines unexpected asynchronous verifiers after one invocation", async () => {
	const simulator = createWorkerd({
		compatibilityDate: "2026-01-01",
		modules: true,
		script: "export default { fetch() { return new Response('ok'); } }",
		d1Databases: { DB: "documents" },
	});
	try {
		const database: CloudflareD1DocumentDatabase =
			await simulator.getD1Database("DB");
		let initializationCalls = 0;
		const executorOptions = {
			database,
			maxInFlight: 2,
			timeoutMs: 1000,
			verify: () => true,
		};
		Object.defineProperty(executorOptions, "verify", {
			value: () => {
				initializationCalls++;
				return new Promise(() => {});
			},
		});
		const executor = createCloudflareD1DocumentExecutor(executorOptions);
		await expect(executor.initialize()).rejects.toMatchObject({
			code: "INITIALIZATION_UNAVAILABLE",
		});
		await expect(executor.initialize()).rejects.toMatchObject({
			code: "INITIALIZATION_UNAVAILABLE",
		});
		expect(initializationCalls).toBe(1);
		let disclosureCalls = 0;
		const disclosureOptions = { ...executorOptions };
		Object.defineProperty(disclosureOptions, "verify", {
			value: () => {
				disclosureCalls++;
				return disclosureCalls === 1 ? true : Promise.resolve(true);
			},
		});
		const disclosure = createCloudflareD1DocumentExecutor(disclosureOptions);
		await expect(disclosure.initialize()).rejects.toMatchObject({
			name: "AtomicDocumentOutcomeUnknown",
			cause: { code: "INITIALIZATION_UNAVAILABLE" },
		});
		await expect(disclosure.initialize()).rejects.toMatchObject({
			code: "INITIALIZATION_UNAVAILABLE",
		});
		expect(disclosureCalls).toBe(2);

		let recordCalls = 0;
		const scopeOptions = {
			graph: {
				bindleName: "shop",
				applicationName: "web",
				resources: {
					web: {
						name: "web",
						kind: "web",
						declaredAllow: [],
						dependsOn: ["data"],
					},
					records: {
						name: "records",
						kind: "data",
						declaredAllow: ["read"],
						dependsOn: [],
					},
				},
				edges: [{ from: "web", to: "records" }],
			},
			resourceName: "records",
			database,
			maxInFlight: 2,
			timeoutMs: 1000,
			verifyStorage: () => true,
			verifyRecords: () => true,
		};
		Object.defineProperty(scopeOptions, "verifyRecords", {
			value: () => {
				recordCalls++;
				return Promise.reject(new Error("unexpected asynchronous verifier"));
			},
		});
		const scope = createCloudflareD1DocumentScope(scopeOptions);
		const request = { dataset: "orders", tenant: "tenant-a", key: "key" };
		await expect(scope.records.read(request)).rejects.toMatchObject({
			code: "RECORD_AUTHORIZER_UNAVAILABLE",
		});
		await expect(scope.records.read(request)).rejects.toMatchObject({
			code: "RECORD_AUTHORIZER_UNAVAILABLE",
		});
		expect(recordCalls).toBe(1);
		await new Promise<void>((resolve) => setImmediate(resolve));
	} finally {
		await simulator.dispose();
	}
}, 120_000);

it("reports a committed write as unknown when its record verifier becomes asynchronous", async () => {
	const simulator = createWorkerd({
		compatibilityDate: "2026-01-01",
		modules: true,
		script: "export default { fetch() { return new Response('ok'); } }",
		d1Databases: { DB: "documents" },
	});
	try {
		const database: CloudflareD1DocumentDatabase =
			await simulator.getD1Database("DB");
		const graph = {
			bindleName: "shop",
			applicationName: "web",
			resources: {
				web: {
					name: "web",
					kind: "web",
					declaredAllow: [],
					dependsOn: ["data"],
				},
				records: {
					name: "records",
					kind: "data",
					declaredAllow: ["read", "write"],
					dependsOn: [],
				},
			},
			edges: [{ from: "web", to: "records" }],
		};
		let calls = 0;
		const settings = {
			graph,
			resourceName: "records",
			database,
			maxInFlight: 2,
			timeoutMs: 10_000,
			verifyStorage: () => true,
			verifyRecords: () => true,
		};
		Object.defineProperty(settings, "verifyRecords", {
			value: () => {
				calls++;
				return calls === 1
					? true
					: Promise.reject(new Error("asynchronous disclosure"));
			},
		});
		const scope = createCloudflareD1DocumentScope(settings);
		await scope.initialize();
		const schema = parseDatasetSchema({
			name: "events",
			version: 1,
			fields: [{ name: "id", type: "string", nullable: false }],
			keyFields: ["id"],
			open: false,
		});
		await scope.datasets.ensureDataset(schema);
		const record = parseCanonicalRecord(schema, { id: "one" });
		const key = encodeRecordKey(schema, record);
		await expect(
			scope.records.write({
				dataset: "events",
				mutations: [upsertMutation("tenant-a", key, record)],
			}),
		).rejects.toBeInstanceOf(AtomicDocumentOutcomeUnknown);
		await expect(
			scope.records.read({ dataset: "events", tenant: "tenant-a", key }),
		).rejects.toMatchObject({ code: "RECORD_AUTHORIZER_UNAVAILABLE" });
		expect(calls).toBe(2);
		const recovery = createCloudflareD1DocumentScope({
			...settings,
			verifyRecords: () => true,
		});
		await recovery.initialize();
		expect(
			await recovery.records.read({
				dataset: "events",
				tenant: "tenant-a",
				key,
			}),
		).toEqual(record);
		await new Promise<void>((resolve) => setImmediate(resolve));
	} finally {
		await simulator.dispose();
	}
}, 120_000);
