import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DurableObjectResource, Providers } from "@alchemy.run/rivet";
import {
	createAtomicDocumentEngine,
	encodeRecordKey,
	parseCanonicalRecord,
	parseDatasetSchema,
	upsertMutation,
} from "@hobo/data-core";
import {
	alchemyTarget,
	createAlchemyIacProvider,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import {
	createRivetDocumentActor,
	createRivetDocumentClient,
} from "@hobo/runtime-rivet";
import { inMemoryState, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
import { setup } from "rivetkit";
import { expect, test } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import {
	createRivetDocumentRecordBinding,
	createRivetHttpDocumentApplication,
	isRivetDocumentRecordBinding,
	isRivetHttpDocumentApplication,
} from "../src/rivet-http-document.js";
import { createRivetHttpDocumentMappers } from "../src/rivet-http-document-mapper.js";
import { testStateOwnership } from "./route-fixture.js";

const digest = (value: string) => `sha256:${value.repeat(64)}`;
function fixture() {
	let valid = true;
	const document = createRivetDocumentActor({
		actorName: "documents",
		semanticDigest: digest("d"),
		maxInFlight: 2,
		timeoutMs: 1000,
		authorize: () => true,
	});
	const values = new Map<string, string>();
	const transport = {
		get: async (key: string) =>
			values.has(key)
				? { found: true, value: values.get(key) }
				: { found: false },
		insert: async (key: string, value: string) => {
			if (values.has(key)) return false;
			values.set(key, value);
			return true;
		},
		transact: async (
			changes: readonly {
				kind: "set" | "delete";
				key: string;
				value?: string;
			}[],
		) => {
			for (const change of changes) {
				if (change.kind === "delete") values.delete(change.key);
				else values.set(change.key, change.value ?? "");
			}
			return true;
		},
	};
	const client = {
		actorName: "documents",
		actorId: "actor-1",
		actorKey: ["tenant-a"],
		semanticDigest: document.semanticDigest,
		transport,
		maxInFlight: 2,
		timeoutMs: 1000,
		verify: () => valid,
	};
	const graph = {
		bindleName: "document-app",
		applicationName: "web",
		resources: {
			web: { kind: "web", name: "web", declaredAllow: [], dependsOn: ["data"] },
			documents: {
				kind: "data",
				name: "documents",
				declaredAllow: ["read", "write"],
				dependsOn: [],
			},
		},
		edges: [{ from: "web", to: "documents" }],
	};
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
	const record = parseCanonicalRecord(schema, { id: "one", qty: "3" });
	const key = encodeRecordKey(schema, record);
	const options = {
		actorName: "web",
		document,
		graph,
		client,
		verifyScope: ({
			client: captured,
		}: {
			client: import("@hobo/runtime-rivet").RivetDocumentClientOptions;
		}) => valid && captured.transport === transport,
		authorizeRecord: ({
			request,
		}: import("@hobo/data-core").BindleDocumentClaim) =>
			valid &&
			request.dataset === "orders" &&
			request.keys.every((item) => item.tenant === "tenant-a"),
		authorizeHttp: ({ actorKey }: { actorKey: readonly string[] }) =>
			actorKey[0] === "tenant-a",
		application:
			(
				records: ReturnType<
					typeof createRivetHttpDocumentApplication
				>["records"],
			) =>
			async () =>
				Response.json(
					await records.read({ dataset: "orders", tenant: "tenant-a", key }),
				),
	};
	const application = createRivetHttpDocumentApplication(options);
	const registry = setup({
		use: { web: application.http.actor, documents: document.actor },
		noWelcome: true,
	});
	const mapperOptions = {
		bindleName: "document-app",
		application,
		source: {
			main: "/src/app-main.ts",
			resourceName: "web",
			kind: "web" as const,
			actorName: "web",
			sourceDigest: digest("a"),
			sourceFence: {
				sourceDigest: digest("a"),
				environmentDigest: document.semanticDigest,
				proofRef: "host:source",
				verify: () => valid,
			},
			registry,
			binding: application.http,
			verifySource: () => valid,
		},
		poolDigest: digest("b"),
		isolationDigest: digest("c"),
		poolHost: {
			deployExternal: () => Effect.void,
			deployCrate: () => Effect.void,
		},
		verifyPool: () => valid,
	};
	const definition = bindle("document-app", (b) => {
		const documents = b.data().allow("read", "write");
		return {
			documents,
			web: b
				.web(application.http.entrypoint)
				.with(sessionReplay({ enabled: false }))
				.dependsOn(documents),
		};
	});
	return {
		application,
		document,
		client,
		graph,
		options,
		mapperOptions,
		definition,
		schema,
		record,
		key,
		revoke: () => {
			valid = false;
		},
	};
}

test("HTTP code receives a scoped document port and loses it when authority is revoked", async () => {
	const f = fixture();
	const engine = createAtomicDocumentEngine(
		createRivetDocumentClient(f.client),
	);
	await engine.datasets.ensureDataset(f.schema);
	await f.application.records.write({
		dataset: "orders",
		mutations: [upsertMutation("tenant-a", f.key, f.record)],
	});
	expect(isRivetHttpDocumentApplication(f.application)).toBe(true);
	expect(isRivetHttpDocumentApplication({ ...f.application })).toBe(false);
	const response = await f.application.http.handle(
		{ name: "web", key: ["tenant-a"], vars: {} },
		new Request("https://example.test/"),
	);
	expect(response.status).toBe(200);
	expect(await response.json()).toMatchObject({ qty: "3" });
	await expect(
		f.application.records.read({
			dataset: "orders",
			tenant: "tenant-b",
			key: f.key,
		}),
	).rejects.toThrow();
	f.revoke();
	expect(isRivetHttpDocumentApplication(f.application)).toBe(false);
	await expect(
		f.application.records.read({
			dataset: "orders",
			tenant: "tenant-a",
			key: f.key,
		}),
	).rejects.toThrow();
});

test("the mapper rejects changed grants, source scope, and missing dependency", () => {
	const f = fixture();
	const mappers = createRivetHttpDocumentMappers(f.mapperOptions);
	const misleading = ["query", "admin"];
	Object.defineProperty(misleading, "every", { value: () => true });
	Object.defineProperty(misleading, "includes", { value: () => true });
	const declaration = {
		kind: "data",
		name: "documents",
		stableId: "data:documents",
		declaredAllow: misleading,
		dependsOn: [],
		annotations: [],
	};
	const input = {
		bindleName: "document-app",
		declaration,
		requirements: {},
		entrypoint: undefined,
		dependencyDeclarations: {},
	};
	expect(() => mappers.data.validate?.(input)).toThrow(
		"BINDLE_GRAPH_UNSUPPORTED",
	);
	expect(() => mappers.data.build({ ...input, dependencies: {} })).toThrow(
		"BINDLE_GRAPH_UNSUPPORTED",
	);
	const changed = bindle("document-app", (b) => {
		const documents = b.data().allow("read");
		return {
			documents,
			web: b
				.web(f.application.http.entrypoint)
				.with(sessionReplay({ enabled: false }))
				.dependsOn(documents),
		};
	});
	expect(() =>
		mapBindleToAlchemy(changed, mappers, {
			assessRequirements: () => ({ status: "supported" }),
		}),
	).toThrow();
	const detached = bindle("document-app", (b) => ({
		documents: b.data().allow("read", "write"),
		web: b
			.web(f.application.http.entrypoint)
			.with(sessionReplay({ enabled: false })),
	}));
	expect(() =>
		mapBindleToAlchemy(detached, mappers, {
			assessRequirements: () => ({ status: "supported" }),
		}),
	).toThrow();
	f.revoke();
	expect(() =>
		mapBindleToAlchemy(f.definition, mappers, {
			assessRequirements: () => ({ status: "supported" }),
		}),
	).toThrow();
});

test("the mapped application and document share one Alchemy DurableObject", async () => {
	const f = fixture();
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
						endpoint: "https://rivet.test",
						namespace: "test",
						token: undefined,
					}),
				delete: () => Effect.void,
			}),
		),
	);
	const stack = Stack(
		"DocumentApp",
		{ providers, state: inMemoryState() },
		mapBindleToAlchemy(
			f.definition,
			createRivetHttpDocumentMappers(f.mapperOptions),
			{ assessRequirements: () => ({ status: "supported" }) },
		).pipe(Effect.map(() => ({}))),
	);
	const directory = mkdtempSync(join(tmpdir(), "hobo-rivet-document-app-"));
	const previous = process.env.ALCHEMY_HOME;
	process.env.ALCHEMY_HOME = join(directory, "auth");
	const provider = createAlchemyIacProvider({
		stateOwnership: testStateOwnership,
		stack,
		runtimeLayer: Alchemist.layer(),
		runtimeDirectory: directory,
		composite: {
			proofRef: "host:source",
			environmentDigest: f.document.semanticDigest,
			sourceRequirements: [
				{
					resourceId: "web",
					resourceType: "Rivet.DurableObject",
					bindleName: "document-app",
					applicationName: "web",
					sourceKind: "rivet-http",
					sourcePath: f.mapperOptions.source.main,
				},
			],
			verifyEnvironment: () => true,
			verifyPlan: ({ sourceClaims }) => sourceClaims.length === 1,
		},
		target: alchemyTarget({
			targetId: "yard",
			tenantId: "tenant",
			stackName: "DocumentApp",
			stage: "test",
			programResourceId: "app",
			sourceDigest: digest("a"),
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
	try {
		const result = await provider.preview({
			programId: "app",
			deploymentId: "d",
			resourceId: "app",
			provider: "rivet",
			driver: "external",
			action: "apply",
			stackName: "DocumentApp",
		});
		expect(result.changes).toBe(1);
	} finally {
		if (previous === undefined) delete process.env.ALCHEMY_HOME;
		else process.env.ALCHEMY_HOME = previous;
		rmSync(directory, { recursive: true, force: true });
	}
});

test("revoking the host scope during a read prevents disclosure", async () => {
	const f = fixture();
	const engine = createAtomicDocumentEngine(
		createRivetDocumentClient(f.client),
	);
	await engine.datasets.ensureDataset(f.schema);
	await engine.records.write({
		dataset: "orders",
		mutations: [upsertMutation("tenant-a", f.key, f.record)],
	});
	let entered!: () => void;
	let release!: () => void;
	const waiting = new Promise<void>((resolve) => {
		entered = resolve;
	});
	const gate = new Promise<void>((resolve) => {
		release = resolve;
	});
	const original = f.client.transport.get;
	f.client.transport.get = async (key: string) => {
		entered();
		await gate;
		return original(key);
	};
	const app = createRivetHttpDocumentApplication(f.options);
	const pending = app.records.read({
		dataset: "orders",
		tenant: "tenant-a",
		key: f.key,
	});
	await waiting;
	f.revoke();
	release();
	await expect(pending).rejects.toThrow();
});

test("client identity, own-data options, and document grants must match", () => {
	const f = fixture();
	expect(() =>
		createRivetHttpDocumentApplication({
			...f.options,
			client: { ...f.client, actorName: "other" },
		}),
	).toThrow("RIVET_SOURCE_MISMATCH");
	expect(() =>
		createRivetHttpDocumentApplication({
			...f.options,
			graph: { ...f.graph, applicationName: "other" },
		}),
	).toThrow();
	expect(() =>
		createRivetHttpDocumentApplication({
			...f.options,
			graph: {
				...f.graph,
				resources: {
					...f.graph.resources,
					documents: {
						...f.graph.resources.documents,
						declaredAllow: ["query"],
					},
				},
			},
		}),
	).toThrow();
	let accessed = false;
	const client = { ...f.client };
	Object.defineProperty(client, "verify", {
		enumerable: true,
		get() {
			accessed = true;
			throw new Error("getter");
		},
	});
	expect(() =>
		createRivetHttpDocumentApplication({ ...f.options, client }),
	).toThrow("RIVET_SOURCE_INVALID");
	expect(accessed).toBe(false);
});

test("invalid asynchronous record decisions are denied and bounded", async () => {
	const f = fixture();
	let calls = 0;
	const options = { ...f.options };
	Object.defineProperty(options, "authorizeRecord", {
		enumerable: true,
		value: () => {
			calls++;
			return new Promise<boolean>(() => {});
		},
	});
	const app = createRivetHttpDocumentApplication(options);
	for (let i = 0; i < 5; i++)
		await expect(
			app.records.read({ dataset: "orders", tenant: "tenant-a", key: f.key }),
		).rejects.toThrow();
	expect(calls).toBe(2);
});

test("reentrant scope authority is bounded before the callback runs", () => {
	const f = fixture();
	let recursive = false;
	let calls = 0;
	let app: ReturnType<typeof createRivetHttpDocumentApplication>;
	app = createRivetHttpDocumentApplication({
		...f.options,
		verifyScope: () => {
			if (!recursive) return true;
			calls++;
			return isRivetHttpDocumentApplication(app);
		},
	});
	recursive = true;
	expect(isRivetHttpDocumentApplication(app)).toBe(false);
	expect(calls).toBe(2);
});

test("document record binding can be composed without creating an HTTP actor", () => {
	const f = fixture();
	const { actorName, document, graph, client, verifyScope, authorizeRecord } =
		f.options;
	const binding = createRivetDocumentRecordBinding({
		actorName,
		document,
		graph,
		client,
		verifyScope,
		authorizeRecord,
	});
	expect(isRivetDocumentRecordBinding(binding)).toBe(true);
	expect(isRivetDocumentRecordBinding({ ...binding })).toBe(false);
	expect(binding.grant).toEqual({
		resourceName: "documents",
		allow: ["read", "write"],
	});
	f.revoke();
	expect(isRivetDocumentRecordBinding(binding)).toBe(false);
});
