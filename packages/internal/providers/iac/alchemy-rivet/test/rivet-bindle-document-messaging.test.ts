import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { durableMessagingOperation } from "@hobo/core";
import {
	createAtomicDocumentEngine,
	encodeRecordKey,
	parseCanonicalRecord,
	parseDatasetSchema,
	upsertMutation,
} from "@hobo/data-core";
import { mapBindleToAlchemy } from "@hobo/iac-alchemy/bindle";
import {
	createAlchemyIacProvider,
	type FinancialPlan,
} from "@hobo/iac-alchemy/provider";
import {
	createRivetDocumentActor,
	createRivetDocumentClient,
} from "@hobo/runtime-rivet";
import { inMemoryState, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import { setup } from "rivetkit";
import { expect, it } from "vitest";
import { bindle } from "../../../../core/bindles/src/bindle.js";
import { sessionReplay } from "../../../../core/bindles/src/session-replay.js";
import {
	createIacFinancialServices,
	type IacFinancialServicesOptions,
} from "../../../../economics/broker/src/iac-financial-services.js";
import { rankIacTargets } from "../../../../economics/dispatcher/src/iac-target-routing.js";
import {
	makeScenario,
	perUnitCharge,
	rehashScenario,
	usage,
	workload,
} from "../../../../economics/pricing/test/fixtures.js";
import { createSqliteBusConformanceHost } from "../../../runtime/rivet/test/fixtures/durable-topic-bus-conformance.js";
import {
	bindRivetBindleMessagingEntrypoint,
	createRivetBindleMessagingApplication,
	inspectRivetBindleMessagingApplication,
	type RivetTopiclessMessagingOptions,
} from "../src/rivet-bindle-messaging.js";
import { createRivetBindleMessagingMappers } from "../src/rivet-bindle-messaging-mapper.js";
import { createRivetBucketRecordBinding } from "../src/rivet-bucket-record.js";
import { inspectRivetRegistry } from "../src/rivet-composition-support.js";
import {
	createRivetDocumentRecordBinding,
	isRivetDocumentRecordBinding,
} from "../src/rivet-http-document.js";
import { bindRivetBindleTopicEntrypoint } from "../src/rivet-http-topic-bus.js";
import { createRivetKvRecordBinding } from "../src/rivet-kv-record.js";
import { createRivetAsyncKvActor } from "../src/rivet-kv-runtime.js";
import { testStateOwnership } from "./route-fixture.js";
import { messagingFixture } from "./support/messaging-fixture.js";
import {
	actorTarget,
	fixtureProviders,
	previewFinancial,
	previewProgram,
} from "./support/preview-fixture.js";

it("binds a queue, topic and scoped documents to the same Rivet application", async () => {
	const fixture = await createSqliteBusConformanceHost();
	try {
		const { clientOptions, bus, queue, transport, hostOptions, sent } =
			await messagingFixture(fixture);
		const definition = bindle("shop", (b) => {
			const events = b.topic().allow("publish");
			const jobs = b.queue().allow("enqueue");
			const documents = b.data().allow("read", "write");
			return {
				events,
				jobs,
				documents,
				web: b
					.web()
					.with(sessionReplay({ enabled: false }))
					.dependsOn(events, jobs, documents),
			};
		});
		let queueVerified = true;
		const options = {
			actorName: "web",
			bus,
			clientOptions,
			verifyScope: () => true,
			authorize: () => true,
			bindle: {
				bindleName: definition.name,
				applicationName: "web",
				resources: definition.resources,
				edges: definition.edges,
				bindings: [
					{ resourceName: "events", topic: "events", subscriptions: [] },
				],
			},
			operations: [
				{
					topic: "events",
					operation: durableMessagingOperation(10000, "topicnonce123456"),
				},
			],
			hostOptions,
			queues: [
				{
					resourceName: "jobs",
					queue,
					transport,
					maxInFlight: 2,
					timeoutMs: 1000,
				},
			],
			now: () => 1000,
			verifyQueue: () => queueVerified,
			application:
				(
					topics: Parameters<
						Parameters<
							typeof createRivetBindleMessagingApplication
						>[0]["application"]
					>[0],
					queues: Parameters<
						Parameters<
							typeof createRivetBindleMessagingApplication
						>[0]["application"]
					>[1],
				) =>
				async () => {
					const published = await topics.topic("events").publish({
						operation: {
							id: durableMessagingOperation(10000, "publishnonce1234").id,
							expiresAtMs: 10000n,
						},
						message: {
							id: "event-1",
							subject: "created",
							payload: new Uint8Array([7]),
							attributes: [],
						},
					});
					const enqueued = await queues.queue("jobs").enqueue({
						operation: {
							id: "v1.10000.queuenonce123456",
							expiresAtMs: 10000n,
						},
						message: {
							idempotencyKey: "job-1",
							body: new Uint8Array([1]),
							attributes: [],
						},
					});
					return Response.json({ topic: published.tag, queue: enqueued.tag });
				},
		};
		const document = createRivetDocumentActor({
			actorName: "documents",
			semanticDigest: bus.semanticDigest,
			maxInFlight: 2,
			timeoutMs: 1000,
			authorize: () => true,
		});
		const values = new Map<string, string>();
		const documentTransport = {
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
				for (const item of changes)
					if (item.kind === "delete") values.delete(item.key);
					else values.set(item.key, item.value ?? "");
				return true;
			},
		};
		const documentClient = {
			actorName: "documents",
			actorId: "doc-1",
			actorKey: ["tenant-a"],
			semanticDigest: document.semanticDigest,
			transport: documentTransport,
			maxInFlight: 2,
			timeoutMs: 1000,
			verify: () => true,
		};
		const data = createAtomicDocumentEngine(
			createRivetDocumentClient(documentClient),
		);
		const schema = parseDatasetSchema({
			name: "orders",
			version: 1,
			fields: [{ name: "id", type: "string", nullable: false }],
			keyFields: ["id"],
			open: false,
		});
		await data.datasets.ensureDataset(schema);
		const record = parseCanonicalRecord(schema, { id: "one" });
		const key = encodeRecordKey(schema, record);
		let authorized = true;
		const doc = createRivetDocumentRecordBinding({
			actorName: "web",
			document,
			graph: options.bindle,
			client: documentClient,
			verifyScope: () => authorized,
			authorizeRecord: ({ request }) =>
				request.keys.every((item) => item.tenant === "tenant-a"),
		});
		const topiclessDefinition = bindle("shop", (b) => {
			const jobs = b.queue().allow("enqueue");
			const documents = b.data().allow("read", "write");
			return {
				jobs,
				documents,
				web: b
					.web()
					.with(sessionReplay({ enabled: false }))
					.dependsOn(jobs, documents),
			};
		});
		let topiclessVerified = true;
		const topiclessOptions = {
			mode: "topicless",
			actorName: "web",
			environmentDigest: bus.semanticDigest,
			verifyScope: () => topiclessVerified,
			authorize: ({ actorKey }) => actorKey[0] === "tenant-a",
			bindle: {
				bindleName: topiclessDefinition.name,
				applicationName: "web",
				resources: topiclessDefinition.resources,
				edges: topiclessDefinition.edges,
				bindings: [],
			},
			queues: [
				{
					resourceName: "jobs",
					queue,
					transport,
					maxInFlight: 2,
					timeoutMs: 1000,
				},
			],
			documents: [doc],
			now: () => 1000,
			verifyQueue: () => true,
			application: (queues, documents) => async () => {
				const found = await documents
					.document("documents")
					.read({ dataset: "orders", tenant: "tenant-a", key });
				return Response.json({
					missing: found === undefined,
					queue: Boolean(queues.queue("jobs")),
				});
			},
		} satisfies RivetTopiclessMessagingOptions;
		const topicless = createRivetBindleMessagingApplication(topiclessOptions);
		const mutableOptions = { ...topiclessOptions };
		const stableCallbacks =
			createRivetBindleMessagingApplication(mutableOptions);
		mutableOptions.verifyScope = () => false;
		mutableOptions.application = () => async () => new Response("changed");
		const stableResponse = await stableCallbacks.application.http.handle(
			{ name: "web", key: ["tenant-a"], vars: {} },
			new Request("https://example.test"),
		);
		expect(await stableResponse.json()).toEqual({ missing: true, queue: true });
		const changedGraph = { ...topiclessOptions.bindle };
		const capturedIdentity = createRivetBindleMessagingApplication({
			...topiclessOptions,
			bindle: changedGraph,
			verifyScope: () => {
				changedGraph.bindleName = "other";
				return true;
			},
		});
		expect(
			inspectRivetBindleMessagingApplication(capturedIdentity)?.bindleName,
		).toBe("shop");
		expect(() =>
			createRivetBindleMessagingApplication({
				...topiclessOptions,
				verifyScope: () => false,
			}),
		).toThrow();
		expect(() =>
			createRivetBindleMessagingApplication({
				...topiclessOptions,
				environmentDigest: "invalid",
			}),
		).toThrow();
		expect(() =>
			createRivetBindleMessagingApplication({
				...topiclessOptions,
				bindle: options.bindle,
			}),
		).toThrow();
		expect("bus" in topicless.application).toBe(false);
		const topiclessHandler = (tenant: string) =>
			topicless.application.http.handle(
				{ name: "web", key: [tenant], vars: {} },
				new Request("https://example.test"),
			);
		expect(await (await topiclessHandler("tenant-a")).json()).toEqual({
			missing: true,
			queue: true,
		});
		expect((await topiclessHandler("tenant-b")).status).toBe(403);
		topiclessVerified = false;
		expect(inspectRivetBindleMessagingApplication(topicless)).toBeUndefined();
		expect((await topiclessHandler("tenant-a")).status).not.toBe(200);
		topiclessVerified = true;
		const revokedDuringRequest = createRivetBindleMessagingApplication({
			...topiclessOptions,
			application: () => async () => {
				topiclessVerified = false;
				return new Response("must-not-be-disclosed");
			},
		});
		const withheld = await revokedDuringRequest.application.http.handle(
			{ name: "web", key: ["tenant-a"], vars: {} },
			new Request("https://example.test"),
		);
		expect(withheld.status).toBe(503);
		expect(await withheld.json()).toEqual({
			error: "authorization-unavailable",
			execution: "possibly-completed",
		});
		topiclessVerified = true;
		const duplicateDefinition = bindle("shop", (b) => {
			const events = b.topic().allow("publish");
			const jobs = b.queue().allow("enqueue");
			const documents = b.data().allow("read", "write");
			const settings = b.kv().allow("get");
			const other = b.kv().allow("get");
			return {
				events,
				jobs,
				documents,
				settings,
				other,
				web: b
					.web()
					.with(sessionReplay({ enabled: false }))
					.dependsOn(events, jobs, documents, settings, other),
			};
		});
		const duplicateGraph = {
			...options.bindle,
			resources: duplicateDefinition.resources,
			edges: duplicateDefinition.edges,
		};
		const makeKv = (actorName: string) => {
			const storage = createRivetAsyncKvActor({
				actorName,
				semanticDigest: bus.semanticDigest,
				verifyIngress: () => true,
				authorize: () => true,
			});
			return createRivetKvRecordBinding({
				actorName: "web",
				resourceName: "settings",
				graph: duplicateGraph,
				storage,
				transport: {
					actorName,
					actorId: `${actorName}-id`,
					actorKey: ["tenant-a"],
					semanticDigest: storage.semanticDigest,
					fetch: async () => new Response(null, { status: 503 }),
					verifyTransport: () => true,
				},
				maxInFlight: 2,
				timeoutMs: 1000,
				verifyScope: () => true,
				verifyKv: () => true,
			});
		};
		expect(() =>
			createRivetBindleMessagingApplication({
				...options,
				bindle: duplicateGraph,
				documents: [doc],
				kv: [makeKv("kv-one"), makeKv("kv-two")],
			}),
		).toThrow("RIVET_SOURCE_INVALID");
		const duplicateBuckets = bindle("shop", (b) => {
			const events = b.topic().allow("publish");
			const jobs = b.queue().allow("enqueue");
			const documents = b.data().allow("read", "write");
			const assets = b.bucket().allow("read");
			const backup = b.bucket().allow("read");
			return {
				events,
				jobs,
				documents,
				assets,
				backup,
				web: b
					.web()
					.with(sessionReplay({ enabled: false }))
					.dependsOn(events, jobs, documents, assets, backup),
			};
		});
		const bucketGraph = {
			...options.bindle,
			resources: duplicateBuckets.resources,
			edges: duplicateBuckets.edges,
		};
		const makeBucket = (actorName: string) => {
			const storage = createRivetAsyncKvActor({
				actorName,
				semanticDigest: bus.semanticDigest,
				verifyIngress: () => true,
				authorize: () => true,
			});
			return createRivetBucketRecordBinding({
				actorName: "web",
				resourceName: "assets",
				graph: bucketGraph,
				storage,
				transport: {
					actorName,
					actorId: `${actorName}-id`,
					actorKey: ["tenant-a"],
					semanticDigest: storage.semanticDigest,
					fetch: async () => new Response(null, { status: 503 }),
					verifyTransport: () => true,
				},
				maxInFlight: 2,
				timeoutMs: 1000,
				verifyScope: () => true,
				verifyBucket: () => true,
			});
		};
		expect(() =>
			createRivetBindleMessagingApplication({
				...options,
				bindle: bucketGraph,
				documents: [doc],
				buckets: [makeBucket("bucket-one"), makeBucket("bucket-two")],
			}),
		).toThrow("RIVET_SOURCE_INVALID");
		expect(() =>
			createRivetBindleMessagingApplication({ ...options, documents: [] }),
		).toThrow();
		expect(() =>
			createRivetBindleMessagingApplication({
				...options,
				documents: [{ ...doc }],
			}),
		).toThrow();
		const app = createRivetBindleMessagingApplication({
			...options,
			documents: [doc],
			application: (topics, queues, documents) => async () => {
				await documents.document("documents").write({
					dataset: "orders",
					mutations: [upsertMutation("tenant-a", key, record)],
				});
				const found = await documents
					.document("documents")
					.read({ dataset: "orders", tenant: "tenant-a", key });
				const message = await (
					await options.application(topics, queues)()
				).json();
				return Response.json(
					Object.assign(Object.create(null), message, { record: found?.id }),
				);
			},
		});
		const registry = setup({
			use: {
				web: app.application.http.actor,
				[bus.actorName]: bus.actor,
				jobs: queue.actor,
				documents: document.actor,
			},
			noWelcome: true,
		});
		const digest = (value: string) => `sha256:${value.repeat(64)}`;
		const mapperOptions = {
			application: app,
			source: {
				main: "/src/main.ts",
				resourceName: "web",
				kind: "web" as const,
				actorName: "web",
				sourceDigest: digest("a"),
				sourceFence: {
					sourceDigest: digest("a"),
					environmentDigest: bus.semanticDigest,
					proofRef: "host:source",
					verify: () => true,
				},
				registry,
				binding: app.application.http,
				verifySource: () => true,
			},
			poolDigest: digest("b"),
			isolationDigest: digest("c"),
			poolHost: {
				deployExternal: () => Effect.void,
				deployDockerfile: () => Effect.void,
				deployCrate: () => Effect.void,
			},
			verifyPool: (claim: {
				readonly documentBindings: readonly (typeof doc)[];
				readonly topicBus: typeof bus | undefined;
				readonly topicBindings: readonly { readonly resourceName: string }[];
				readonly queueBindings: readonly {
					readonly resourceName: string;
					readonly queue: typeof queue;
				}[];
			}) =>
				claim.documentBindings.length === 1 &&
				claim.documentBindings[0] === doc &&
				claim.topicBus === bus &&
				claim.topicBindings.length === 1 &&
				claim.topicBindings[0]?.resourceName === "events" &&
				claim.queueBindings.length === 1 &&
				claim.queueBindings[0]?.resourceName === "jobs" &&
				claim.queueBindings[0]?.queue === queue,
		};
		const inspected = inspectRivetRegistry(registry);
		expect(inspected?.names).toHaveLength(4);
		expect(inspected?.actor("documents")).toBe(document.actor);
		expect(inspected?.actor(bus.actorName)).toBe(bus.actor);
		expect(inspected?.actor("web")).toBe(app.application.http.actor);
		expect(inspected?.actor("jobs")).toBe(queue.actor);

		expect(mapperOptions.source.binding).toBe(app.application.http);
		expect(inspectRivetBindleMessagingApplication(app)).toBe(
			inspectRivetBindleMessagingApplication(app),
		);
		expect(isRivetDocumentRecordBinding(doc)).toBe(true);
		expect(inspectRivetBindleMessagingApplication(app)?.documents).toHaveLength(
			1,
		);
		expect(() =>
			createRivetBindleMessagingMappers({
				...mapperOptions,
				verifyPool: ({ queueBindings }) => queueBindings[0]?.queue !== queue,
			}),
		).toThrow();
		expect(() =>
			createRivetBindleMessagingMappers({
				...mapperOptions,
				verifyPool: ({ topicBus }) => topicBus !== bus,
			}),
		).toThrow();
		const mappers = createRivetBindleMessagingMappers(mapperOptions);
		expect(mappers.queue?.operations).toEqual(["enqueue"]);
		expect(mappers.topic?.operations).toEqual(["publish"]);
		expect(mappers.data?.operations).toEqual(["read", "write"]);
		const validateGraph = mappers.web.validateGraph;
		if (
			!validateGraph ||
			!definition.resources.web ||
			!definition.resources.events ||
			!definition.resources.jobs ||
			!definition.resources.documents
		)
			throw Error("missing mapping graph");
		const mappingGraph = {
			bindleName: "shop",
			requirements: definition.requirements,
			nodes: {
				web: {
					declaration: definition.resources.web,
					dependencies: ["events", "jobs", "documents"],
				},
				events: { declaration: definition.resources.events, dependencies: [] },
				jobs: { declaration: definition.resources.jobs, dependencies: [] },
				documents: {
					declaration: definition.resources.documents,
					dependencies: [],
				},
			},
		};
		const everyDescriptor = Object.getOwnPropertyDescriptor(
			Array.prototype,
			"every",
		);
		const includesDescriptor = Object.getOwnPropertyDescriptor(
			Array.prototype,
			"includes",
		);
		let rejected = false;
		try {
			Object.defineProperty(Array.prototype, "every", {
				configurable: true,
				writable: true,
				value: () => true,
			});
			Object.defineProperty(Array.prototype, "includes", {
				configurable: true,
				writable: true,
				value: () => true,
			});
			validateGraph(mappingGraph);
			try {
				validateGraph({
					...mappingGraph,
					nodes: {
						...mappingGraph.nodes,
						web: {
							...mappingGraph.nodes.web,
							dependencies: ["events", "other"],
						},
					},
				});
			} catch {
				rejected = true;
			}
		} finally {
			if (everyDescriptor)
				Object.defineProperty(Array.prototype, "every", everyDescriptor);
			if (includesDescriptor)
				Object.defineProperty(Array.prototype, "includes", includesDescriptor);
		}
		expect(rejected).toBe(true);
		let accessed = false;
		const forgedDependencies = ["events", "jobs", "documents"];
		Object.defineProperty(forgedDependencies, "0", {
			enumerable: true,
			get() {
				accessed = true;
				return "events";
			},
		});
		expect(() =>
			validateGraph({
				...mappingGraph,
				nodes: {
					...mappingGraph.nodes,
					web: { ...mappingGraph.nodes.web, dependencies: forgedDependencies },
				},
			}),
		).toThrow("BINDLE_GRAPH_UNSUPPORTED");
		expect(accessed).toBe(false);
		const providers = fixtureProviders("web", "https://rivet.test", "test");
		const topiclessRegistry = setup({
			use: {
				web: topicless.application.http.actor,
				jobs: queue.actor,
				documents: document.actor,
			},
			noWelcome: true,
		});
		const topiclessMappers = createRivetBindleMessagingMappers({
			...mapperOptions,
			application: topicless,
			source: {
				...mapperOptions.source,
				registry: topiclessRegistry,
				binding: topicless.application.http,
			},
			verifyPool: ({
				topicBus,
				topicBindings,
				queueBindings,
				documentBindings,
			}) =>
				topicBus === undefined &&
				topicBindings.length === 0 &&
				queueBindings[0]?.queue === queue &&
				documentBindings[0] === doc,
		});
		expect(() =>
			createRivetBindleMessagingMappers({
				...mapperOptions,
				application: topicless,
				source: {
					...mapperOptions.source,
					registry: topiclessRegistry,
					binding: topicless.application.http,
					sourceFence: {
						...mapperOptions.source.sourceFence,
						environmentDigest: digest("f"),
					},
				},
				verifyPool: () => true,
			}),
		).toThrow();
		const topiclessDeployed = bindRivetBindleMessagingEntrypoint(
			topiclessDefinition,
			topicless,
		);
		expect(
			bindRivetBindleMessagingEntrypoint(
				topiclessDeployed,
				topicless,
			).entrypoint("web"),
		).toBe(topicless.application.http.entrypoint);
		expect(() =>
			bindRivetBindleMessagingEntrypoint(
				{ ...topiclessDeployed, entrypoint: () => () => new Response("other") },
				topicless,
			),
		).toThrow();
		const topiclessMapped = await Effect.runPromise(
			mapBindleToAlchemy(topiclessDeployed, topiclessMappers, {
				assessRequirements: () => ({ status: "supported" }),
			}).pipe(
				Effect.provideService(StackContext, {
					name: "Topicless",
					stage: "test",
					resources: {},
					bindings: {},
					actions: {},
				}),
				Effect.provide(providers),
			),
		);
		expect(topiclessMapped.resources).toHaveLength(1);
		expect(topiclessMapped.resources[0]?.Type).toBe("Rivet.DurableObject");
		expect(topiclessMapped.primary.web).toBe(topiclessMapped.primary.jobs);
		expect(topiclessMapped.primary.documents).toBe(
			topiclessMapped.primary.jobs,
		);
		const deployed = bindRivetBindleTopicEntrypoint(
			definition,
			app.application,
		);
		const missingQueue = setup({
			use: { web: app.application.http.actor, [bus.actorName]: bus.actor },
			noWelcome: true,
		});
		expect(() =>
			createRivetBindleMessagingMappers({
				...mapperOptions,
				source: { ...mapperOptions.source, registry: missingQueue },
			}),
		).toThrow();
		const appDeclaration = deployed.resources.web;
		const validateWeb = mappers.web.validate;
		if (!appDeclaration || !validateWeb)
			throw new Error("application declaration missing");
		expect(() =>
			validateWeb({
				bindleName: "shop",
				declaration: appDeclaration,
				entrypoint: app.application.http.entrypoint,
				requirements: definition.requirements,
				dependencyDeclarations: {},
			}),
		).toThrow("BINDLE_GRAPH_UNSUPPORTED");
		const dataMapper = mappers.data;
		const dataDeclaration = deployed.resources.documents;
		const jobsDeclaration = definition.resources.jobs;
		if (!dataMapper || !dataDeclaration || !jobsDeclaration)
			throw new Error("document declaration missing");
		expect(() =>
			dataMapper.build({
				bindleName: "shop",
				declaration: dataDeclaration,
				entrypoint: undefined,
				requirements: definition.requirements,
				dependencyDeclarations: { jobs: jobsDeclaration },
				dependencies: {},
				bindingDependencies: {},
			}),
		).toThrow("BINDLE_GRAPH_UNSUPPORTED");
		const mapped = await Effect.runPromise(
			mapBindleToAlchemy(deployed, mappers, {
				assessRequirements: () => ({ status: "supported" }),
			}).pipe(
				Effect.provideService(StackContext, {
					name: "Shop",
					stage: "test",
					resources: {},
					bindings: {},
					actions: {},
				}),
				Effect.provide(providers),
			),
		);
		expect(mapped.resources).toHaveLength(1);
		expect(mapped.resources[0]?.Type).toBe("Rivet.DurableObject");
		expect(mapped.primary.events).toBe(mapped.primary.jobs);
		expect(mapped.primary.web).toBe(mapped.primary.jobs);
		expect(mapped.primary.documents).toBe(mapped.primary.jobs);
		const directory = mkdtempSync(
			join(tmpdir(), "hobo-rivet-composed-pricing-"),
		);
		const previous = process.env.ALCHEMY_HOME;
		process.env.ALCHEMY_HOME = join(directory, "auth");
		try {
			const plans: FinancialPlan[] = [];
			const stack = Stack(
				"Shop",
				{ providers, state: inMemoryState() },
				mapBindleToAlchemy(deployed, mappers, {
					assessRequirements: () => ({ status: "supported" }),
				}).pipe(Effect.map(() => ({}))),
			);
			const provider = createAlchemyIacProvider({
				stack,
				stateOwnership: testStateOwnership,
				runtimeLayer: Alchemist.layer(),
				runtimeDirectory: directory,
				composite: {
					proofRef: "host:source",
					environmentDigest: bus.semanticDigest,
					sourceRequirements: [
						{
							resourceId: "web",
							resourceType: "Rivet.DurableObject",
							bindleName: "shop",
							applicationName: "web",
							sourceKind: "rivet-http",
							sourcePath: mapperOptions.source.main,
						},
					],
					verifyEnvironment: () => true,
					verifyPlan: ({ sourceClaims }) => sourceClaims.length === 1,
				},
				target: actorTarget({
					targetId: "yard",
					tenantId: "tenant-a",
					stackName: "Shop",

					programResourceId: "app",
					sourceDigest: digest("a"),
					inventoryEvidenceRef: "inventory:1",

					resourceId: "web",

					providerAccountRef: "account-a",
				}),
				financial: previewFinancial(plans),
			});
			expect(
				(await provider.preview(previewProgram("Shop", "app", "d"))).changes,
			).toBe(1);
			const plan = plans[0];
			if (!plan) throw new Error("missing financial plan");
			expect(plan.resources.map((resource) => resource.resourceId)).toEqual([
				"web",
			]);
			const base = {
				authority: {} as IacFinancialServicesOptions["authority"],
				now: () => "2026-01-02T00:00:00Z",
				verifyLiability: () => false,
				authorize: () => {
					throw new Error("unexpected authorization");
				},
				issueLiability: () => {
					throw new Error("unexpected liability");
				},
			};
			expect(createIacFinancialServices(base).assess(plan)).toMatchObject({
				quote: { ok: false, code: "PRICING_MODEL_UNAVAILABLE" },
				budget: { evaluation: "not-evaluated" },
			});
			const unpriced = {
				authorize: () => {
					throw new Error("unexpected authorization");
				},
			};
			expect(
				createIacFinancialServices({ ...base, unpriced }).assess(plan),
			).toMatchObject({
				admissionPath: {
					kind: "unpriced-policy",
					budget: "bypassed-if-authorized",
				},
			});
			const scenario = makeScenario({
				charges: [perUnitCharge("runtime", "minute", "0.25")],
				candidate: [workload("agreement-a", [usage("minute", "4", "minute")])],
			});
			const product = scenario.catalog?.products[0];
			const agreement = scenario.state?.agreements[0];
			const candidate = scenario.candidate[0];
			if (!product || !agreement || !candidate)
				throw new Error("invalid pricing fixture");
			product.id = "actor";
			product.providerId = "fixture-host";
			agreement.productId = "actor";
			candidate.productRef = "actor";
			rehashScenario(scenario);
			const pricing = { modelId: "terms", revision: "1", scenario };
			expect(
				createIacFinancialServices({
					...base,
					unpriced,
					pricing: { ...pricing, bindings: [] },
				}).assess(plan),
			).toMatchObject({
				quote: { ok: false, code: "TARGET_PRICING_INCOMPLETE" },
				admissionPath: { kind: "unavailable" },
			});
			const assessment = createIacFinancialServices({
				...base,
				pricing: {
					...pricing,
					bindings: [{ resourceId: "web", candidateIndex: 0 }],
				},
			}).assess(plan);
			expect(assessment).toMatchObject({
				quote: { ok: true },
				admissionPath: { kind: "bounded-budget" },
			});
			if (
				assessment.pricing.state.case !== "model" ||
				!assessment.pricing.state.value.scenario
			)
				throw new Error("pricing model missing");
			const { action, at, horizon } = assessment.pricing.state.value.scenario;
			const ranking = rankIacTargets({
				tenantId: "tenant-a",
				workloadRef: "workload:1",
				action,
				at,
				horizon,
				candidates: [
					{
						workloadRef: "workload:1",
						inventory: assessment.inventory,
						pricing: assessment.pricing,
					},
				],
			});
			expect(ranking.ranking.map((candidate) => candidate.targetId)).toEqual([
				"yard",
			]);
		} finally {
			if (previous === undefined) delete process.env.ALCHEMY_HOME;
			else process.env.ALCHEMY_HOME = previous;
			rmSync(directory, { recursive: true, force: true });
		}

		const unsupportedQuery = bindle("shop", (b) => {
			const events = b.topic().allow("publish");
			const jobs = b.queue().allow("enqueue");
			const documents = b.data().allow("read", "write", "query");
			return {
				events,
				jobs,
				documents,
				web: b
					.web(app.application.http.entrypoint)
					.with(sessionReplay({ enabled: false }))
					.dependsOn(events, jobs, documents),
			};
		});
		expect(() =>
			mapBindleToAlchemy(unsupportedQuery, mappers, {
				assessRequirements: () => ({ status: "supported" }),
			}),
		).toThrow("PRIMITIVE_UNSUPPORTED");
		const wrongGrant = bindle("shop", (b) => {
			const events = b.topic().allow("publish");
			const jobs = b.queue().allow("enqueue", "dequeue");
			return {
				events,
				jobs,
				web: b
					.web(app.application.http.entrypoint)
					.with(sessionReplay({ enabled: false }))
					.dependsOn(events, jobs),
			};
		});
		expect(() =>
			mapBindleToAlchemy(wrongGrant, mappers, {
				assessRequirements: () => ({ status: "supported" }),
			}),
		).toThrow();
		const handler = app.application.http.entrypoint();
		expect(
			await (await handler(new Request("https://example.test"))).json(),
		).toEqual({ topic: "committed", queue: "committed", record: "one" });
		expect(sent()).toBe(1);
		authorized = false;
		expect(() => app.documents.document("documents")).toThrow();
		expect(() =>
			mapBindleToAlchemy(deployed, mappers, {
				assessRequirements: () => ({ status: "supported" }),
			}),
		).toThrow();
		authorized = true;
		queueVerified = false;
		expect(
			(
				await app.queues.queue("jobs").enqueue({
					operation: { id: "v1.10000.queuenonce123457", expiresAtMs: 10000n },
					message: {
						idempotencyKey: "job-2",
						body: new Uint8Array([2]),
						attributes: [],
					},
				})
			).tag,
		).toBe("unknown");
		expect(sent()).toBe(1);
		expect(() =>
			createRivetBindleMessagingApplication({ ...options, queues: [] }),
		).toThrow();
	} finally {
		await fixture.controls.close();
	}
});
