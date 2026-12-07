import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DurableObjectResource, Providers } from "@alchemy.run/rivet";
import {
	DURABLE_QUEUE_MAX_LIMITS,
	type DurableQueue,
	durableMessagingOperation,
} from "@hobo/core";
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
	type FinancialPlan,
	mapBindleToAlchemy,
} from "@hobo/iac-alchemy";
import {
	createDurableMessagingLifecycle,
	createDurableMessagingLimitsGrant,
	createDurableMessagingPortMetadataGrant,
} from "@hobo/runtime-core/durable-messaging-host";
import { createDurableQueueWitHost } from "@hobo/runtime-core/durable-queue-host";
import {
	createRivetDocumentActor,
	createRivetDocumentClient,
	createRivetDurableQueueActor,
	createRivetDurableTopicBusActor,
	createRivetDurableTopicMetadataGrant,
} from "@hobo/runtime-rivet";
import { inMemoryState, Stack } from "alchemy";
import * as Alchemist from "alchemy/Alchemist";
import * as Provider from "alchemy/Provider";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import * as Layer from "effect/Layer";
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
	createRivetBindleMessagingApplication,
	inspectRivetBindleMessagingApplication,
} from "../src/rivet-bindle-messaging.js";
import { createRivetBindleMessagingMappers } from "../src/rivet-bindle-messaging-mapper.js";
import { createRivetBucketRecordBinding } from "../src/rivet-bucket-record.js";
import { inspectRivetRegistry } from "../src/rivet-composition-support.js";
import {
	createRivetDocumentRecordBinding,
	isRivetDocumentRecordBinding,
} from "../src/rivet-http-document.js";
import { bindRivetBindleTopicEntrypoint } from "../src/rivet-http-topic-bus.js";
import { createRivetAsyncKvActor } from "../src/rivet-kv.js";
import { createRivetKvRecordBinding } from "../src/rivet-kv-record.js";
import { testStateOwnership } from "./route-fixture.js";

it("binds a queue, topic and scoped documents to the same Rivet application", async () => {
	const fixture = await createSqliteBusConformanceHost();
	try {
		const clientOptions = {
			...(await fixture.open("tenant-a")),
			metadataGrant: createRivetDurableTopicMetadataGrant(),
		};
		const bus = createRivetDurableTopicBusActor({
			actorName: clientOptions.binding.actorName,
			semanticDigest: clientOptions.binding.semanticDigest,
			now: () => 1000,
			resolveScope: () => ({ tenant: "tenant-a", instance: "orders" }),
			authorize: () => true,
			authorizeInstanceScope: () => true,
			verifyIngress: () => true,
		});
		const queue = createRivetDurableQueueActor({
			actorName: "jobs",
			queueKey: "jobs",
			semanticDigest: `sha256:${"d".repeat(64)}`,
			allow: ["enqueue"],
			limits: DURABLE_QUEUE_MAX_LIMITS,
			now: () => 1000,
			maxInFlight: 2,
			timeoutMs: 1000,
			authorize: () => true,
		});
		let sent = 0;
		const port: DurableQueue = {
			limits: async () => ({ status: "available", value: queue.limits }),
			enqueue: async (input) => {
				sent++;
				return {
					status: "committed",
					value: {
						messageId: "m1",
						idempotencyKey: input.message.idempotencyKey,
					},
				};
			},
			dequeue: async () => ({ status: "committed", value: [] }),
			complete: async () => ({ status: "rejected", code: "lease-lost" }),
			release: async () => ({ status: "rejected", code: "lease-lost" }),
			extendLease: async () => ({ status: "rejected", code: "lease-lost" }),
		};
		const transport = createDurableQueueWitHost(port, {
			limits: queue.limits,
			now: () => 1000,
			maxInFlight: 2,
			timeoutMs: 1000,
			authorize: () => true,
		});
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
			hostOptions: (
				topicPort: Parameters<
					Parameters<
						typeof createRivetBindleMessagingApplication
					>[0]["hostOptions"]
				>[0],
			) => {
				const portMetadataGrant = createDurableMessagingPortMetadataGrant({
					port: topicPort,
					limits: clientOptions.binding.limits,
					verify: () => true,
				});
				return {
					provisioning: {
						limitsGrant: createDurableMessagingLimitsGrant(),
						lifecycle: createDurableMessagingLifecycle(),
						portMetadataGrant,
						authorize: () => true,
					},
					application: {
						limitsGrant: createDurableMessagingLimitsGrant(),
						lifecycle: createDurableMessagingLifecycle(),
						portMetadataGrant,
						verify: () => true,
					},
				};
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
				return Response.json({ ...message, record: found?.id });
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
				deployCrate: () => Effect.void,
			},
			verifyPool: (claim: {
				readonly documentBindings: readonly (typeof doc)[];
			}) =>
				claim.documentBindings.length === 1 &&
				claim.documentBindings[0] === doc,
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
				target: alchemyTarget({
					targetId: "yard",
					tenantId: "tenant-a",
					stackName: "Shop",
					stage: "test",
					programResourceId: "app",
					sourceDigest: digest("a"),
					inventoryEvidenceRef: "inventory:1",
					resources: [
						{
							resourceId: "web",
							resourceType: "Rivet.DurableObject",
							providerId: "rivet",
							providerAccountRef: "account-a",
							productId: "actor",
						},
					],
				}),
				financial: {
					assess: (plan) => {
						plans.push(plan);
						return { inventory: plan };
					},
					admit: async () => {
						throw new Error("unexpected admission");
					},
					revalidate: () => true,
					uncertain: () => {},
				},
			});
			expect(
				(
					await provider.preview({
						programId: "app",
						deploymentId: "d",
						resourceId: "app",
						provider: "rivet",
						driver: "external",
						action: "apply",
						stackName: "Shop",
					})
				).changes,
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
			product.providerId = "rivet";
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
		expect(sent).toBe(1);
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
		expect(sent).toBe(1);
		expect(() =>
			createRivetBindleMessagingApplication({ ...options, queues: [] }),
		).toThrow();
	} finally {
		await fixture.controls.close();
	}
});
