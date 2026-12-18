/* oxlint-disable anti-slop/no-runtime-typeof */
import { types } from "node:util";
import type { Providers } from "@alchemy.run/rivet";
import type {
	AlchemyPrimitiveGraph,
	AlchemyPrimitiveInput,
	AlchemyPrimitiveMapper,
	PrimitiveDeclaration,
} from "@hobo/iac-alchemy/bindle-contract";
import { AlchemyIacError } from "@hobo/iac-alchemy/errors";
import type { Stack } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import { bindRivetHttpSource } from "./rivet.js";
import {
	inspectRivetBindleMessagingApplication,
	type RivetBindleMessagingApplication,
	type RivetBindleMessagingCapture,
	type RivetTopiclessHttpApplication,
} from "./rivet-bindle-messaging.js";
import {
	appendBounded,
	everyBounded,
	filterBounded,
	findBounded,
	includesBounded,
	mapBounded,
	someBounded,
	sortedBounded,
} from "./rivet-bounded-array.js";
import {
	inspectRivetRegistry,
	isRivetSynchronousTrue,
} from "./rivet-composition-support.js";
import {
	capturePoolHostOptions,
	composeExternalPool,
	type RivetExternalPoolOptions,
} from "./rivet-external-pool-composition.js";
import {
	isRivetHttpTopicBusApplication,
	type RivetHttpTopicBusApplication,
} from "./rivet-http-topic-bus.js";
import { hasDisabledJobReplay } from "./rivet-job-mapper.js";
import {
	createRivetMultiPoolPrimitiveMappers,
	type RivetPoolSource,
} from "./rivet-multi.js";
import type { RivetHttpEntrypoint } from "./rivet-runtime.js";

export interface RivetBindleMessagingMapperOptions<Services = never>
	extends RivetPoolSource<RivetHttpEntrypoint> {
	readonly application: RivetBindleMessagingApplication<
		RivetHttpTopicBusApplication | RivetTopiclessHttpApplication
	>;
	readonly externalPool?: Omit<
		RivetExternalPoolOptions<Services>,
		"source" | "application"
	>;
	readonly verifyPool: (
		claim: RivetPoolSource<RivetHttpEntrypoint> & {
			readonly application: RivetBindleMessagingApplication<
				RivetHttpTopicBusApplication | RivetTopiclessHttpApplication
			>;
			readonly topicBus: RivetHttpTopicBusApplication["bus"] | undefined;
			readonly topicBindings: RivetBindleMessagingCapture["topics"];
			readonly queueBindings: RivetBindleMessagingCapture["queues"];
			readonly documentBindings: readonly import("./rivet-http-document.js").RivetDocumentRecordBinding[];
			readonly kvBindings: readonly import("./rivet-kv-record.js").RivetKvRecordBinding[];
			readonly bucketBindings: readonly import("./rivet-bucket-record.js").RivetBucketRecordBinding[];
			readonly jobBindings: readonly {
				readonly resourceName: string;
				readonly job: import("@hobo/runtime-rivet").RivetJobBinding;
			}[];
			readonly scheduleBindings: readonly {
				readonly resourceName: string;
				readonly scheduler: import("@hobo/runtime-rivet").RivetSchedulerBinding;
			}[];
		},
	) => boolean;
}
function invalid(): never {
	throw new AlchemyIacError(
		"BINDLE_GRAPH_UNSUPPORTED",
		"the messaging graph does not match the verified application and pool",
	);
}
function boundedStrings(value: readonly string[]): boolean {
	if (
		!Array.isArray(value) ||
		types.isProxy(value) ||
		Object.getPrototypeOf(value) !== Array.prototype ||
		value.length > 256 ||
		Reflect.ownKeys(value).length !== value.length + 1
	)
		return false;
	for (let index = 0; index < value.length; index++) {
		const field = Object.getOwnPropertyDescriptor(value, String(index));
		if (
			field?.enumerable !== true ||
			!Object.hasOwn(field, "value") ||
			typeof field.value !== "string"
		)
			return false;
	}
	return true;
}
function same(left: readonly string[], right: readonly string[]): boolean {
	if (
		!boundedStrings(left) ||
		!boundedStrings(right) ||
		left.length !== right.length
	)
		return false;
	const orderedLeft = sortedBounded(left);
	const orderedRight = sortedBounded(right);
	return everyBounded(
		orderedLeft,
		(item, index) => item === orderedRight[index],
	);
}
export function createRivetBindleMessagingMappers<
	Requirements,
	Services = never,
>(
	options: RivetBindleMessagingMapperOptions<Services>,
): Readonly<
	Record<
		"api" | "web" | "service" | "ui",
		AlchemyPrimitiveMapper<
			RivetHttpEntrypoint,
			Requirements,
			Providers | Services | Stack
		>
	> &
		Partial<
			Record<
				"data" | "queue" | "topic" | "kv" | "bucket" | "job" | "schedule",
				AlchemyPrimitiveMapper<
					RivetHttpEntrypoint,
					Requirements,
					Providers | Services | Stack
				>
			>
		>
> {
	type BuildInput = Parameters<
		AlchemyPrimitiveMapper<
			RivetHttpEntrypoint,
			Requirements,
			Providers | Services | Stack
		>["build"]
	>[0];
	if (typeof options !== "object" || options === null || types.isProxy(options))
		return invalid();
	const fields = [
		"source",
		"poolDigest",
		"isolationDigest",
		"poolHost",
		"application",
		"verifyPool",
	];
	const hasExternalPool = Object.hasOwn(options, "externalPool");
	if (hasExternalPool) fields.push("externalPool");
	if (
		Reflect.ownKeys(options).length !== fields.length ||
		someBounded(fields, (key) => {
			const field = Object.getOwnPropertyDescriptor(options, key);
			return field?.enumerable !== true || !Object.hasOwn(field, "value");
		})
	)
		return invalid();
	const { application, verifyPool, poolDigest, isolationDigest, poolHost } =
		options;
	const captured = inspectRivetBindleMessagingApplication(application);
	if (
		!captured ||
		typeof verifyPool !== "function" ||
		types.isProxy(verifyPool)
	)
		return invalid();
	const source = bindRivetHttpSource(options.source);
	if (
		captured.externals.length > 0 !== hasExternalPool ||
		(hasExternalPool && options.externalPool === undefined)
	)
		return invalid();
	const pool = Object.freeze({ source, poolDigest, isolationDigest, poolHost });
	const unsortedNames: string[] = [];
	for (let i = 0; i < captured.topics.length; i++) {
		const entry = captured.topics[i];
		if (!entry) return invalid();
		appendBounded(unsortedNames, entry.resourceName);
	}
	for (let i = 0; i < captured.queues.length; i++) {
		const entry = captured.queues[i];
		if (!entry) return invalid();
		appendBounded(unsortedNames, entry.resourceName);
	}
	for (let i = 0; i < captured.documents.length; i++) {
		const entry = captured.documents[i];
		if (!entry) return invalid();
		appendBounded(unsortedNames, entry.grant.resourceName);
	}
	for (let i = 0; i < captured.kv.length; i++) {
		const entry = captured.kv[i];
		if (!entry) return invalid();
		appendBounded(unsortedNames, entry.grant.resourceName);
	}
	for (let i = 0; i < captured.buckets.length; i++) {
		const entry = captured.buckets[i];
		if (!entry) return invalid();
		appendBounded(unsortedNames, entry.grant.resourceName);
	}
	for (let i = 0; i < captured.jobs.length; i++) {
		const entry = captured.jobs[i];
		if (!entry) return invalid();
		appendBounded(unsortedNames, entry.resourceName);
	}
	for (let i = 0; i < captured.schedules.length; i++) {
		const entry = captured.schedules[i];
		if (!entry) return invalid();
		appendBounded(unsortedNames, entry.resourceName);
	}
	const names = Object.freeze(sortedBounded(unsortedNames));
	const externalNames = Object.freeze(
		sortedBounded(
			mapBounded(captured.externals, (entry) => entry.grant.resourceName),
		),
	);
	const allNames = Object.freeze(sortedBounded([...names, ...externalNames]));
	const owner = names[0];
	if (
		!owner ||
		someBounded(
			allNames,
			(name, index) => index > 0 && name === allNames[index - 1],
		) ||
		source.resourceName !== captured.applicationName
	)
		return invalid();
	const matches = () => {
		try {
			const registry = inspectRivetRegistry(source.registry);
			const app = application.application;
			const bus = isRivetHttpTopicBusApplication(app) ? app.bus : undefined;
			return (
				inspectRivetBindleMessagingApplication(application) === captured &&
				source.binding === app.http &&
				source.actorName === app.http.actorName &&
				source.sourceFence.environmentDigest ===
					(bus?.semanticDigest ?? captured.environmentDigest) &&
				registry?.names.length ===
					1 +
						Number(bus !== undefined) +
						captured.queues.length +
						captured.documents.length +
						captured.kv.length +
						captured.buckets.length +
						captured.jobs.length +
						captured.schedules.length &&
				registry.actor(app.http.actorName) === app.http.actor &&
				(bus === undefined || registry.actor(bus.actorName) === bus.actor) &&
				everyBounded(
					captured.documents,
					(binding) =>
						registry.actor(binding.document.actorName) ===
						binding.document.actor,
				) &&
				everyBounded(
					captured.queues,
					({ queue }) => registry.actor(queue.actorName) === queue.actor,
				) &&
				everyBounded(
					captured.kv,
					(binding) =>
						registry.actor(binding.storage.actorName) === binding.storage.actor,
				) &&
				everyBounded(
					captured.buckets,
					(binding) =>
						registry.actor(binding.storage.actorName) === binding.storage.actor,
				) &&
				everyBounded(
					captured.jobs,
					({ job }) => registry.actor(job.actorName) === job.actor,
				) &&
				everyBounded(
					captured.schedules,
					({ scheduler }) =>
						registry.actor(scheduler.actorName) === scheduler.actor,
				)
			);
		} catch {
			return false;
		}
	};
	const verifyComposedPool = (entry: RivetPoolSource<RivetHttpEntrypoint>) => {
		if (
			!matches() ||
			entry.source.binding !== application.application.http ||
			entry.source.registry !== source.registry
		)
			return false;
		try {
			return (
				isRivetSynchronousTrue(
					verifyPool(
						Object.freeze({
							...entry,
							application,
							topicBus: isRivetHttpTopicBusApplication(application.application)
								? application.application.bus
								: undefined,
							topicBindings: captured.topics,
							queueBindings: captured.queues,
							documentBindings: captured.documents,
							kvBindings: captured.kv,
							bucketBindings: captured.buckets,
							jobBindings: captured.jobs,
							scheduleBindings: captured.schedules,
						}),
					),
				) && matches()
			);
		} catch {
			return false;
		}
	};
	const base = createRivetMultiPoolPrimitiveMappers<
		RivetHttpEntrypoint,
		Requirements
	>([pool], verifyComposedPool);
	const externalOptions =
		options.externalPool === undefined
			? undefined
			: capturePoolHostOptions(options.externalPool);
	if (
		options.externalPool !== undefined &&
		Reflect.ownKeys(options.externalPool).length !== 3
	)
		return invalid();
	const externalMappers =
		externalOptions === undefined
			? undefined
			: composeExternalPool<Requirements, Services>(
					{
						...externalOptions,
						source,
						application,
						verifyPool: (claim) =>
							isRivetSynchronousTrue(externalOptions.verifyPool(claim)) &&
							verifyComposedPool({ ...pool, poolHost: claim.poolHost }),
					},
					"composed",
				);
	const expectedGrant = (name: string) => {
		const topic = findBounded(
			captured.topics,
			(entry) => entry.resourceName === name,
		);
		if (topic) {
			const allow: string[] = [];
			if (topic.grant.publish) appendBounded(allow, "publish");
			if (topic.grant.subscriptions.length) appendBounded(allow, "subscribe");
			return { kind: "topic", allow };
		}
		const queue = findBounded(
			captured.queues,
			(entry) => entry.resourceName === name,
		);
		if (queue) return { kind: "queue", allow: queue.queue.allow };
		const document = findBounded(
			captured.documents,
			(entry) => entry.grant.resourceName === name,
		);
		if (document) return { kind: "data", allow: document.grant.allow };
		const kv = findBounded(
			captured.kv,
			(entry) => entry.grant.resourceName === name,
		);
		if (kv) return { kind: "kv", allow: kv.grant.allow };
		const bucket = findBounded(
			captured.buckets,
			(entry) => entry.grant.resourceName === name,
		);
		if (bucket) return { kind: "bucket", allow: bucket.grant.allow };
		const job = findBounded(
			captured.jobs,
			(entry) => entry.resourceName === name,
		);
		if (job) return { kind: "job", allow: ["submit"] };
		const schedule = findBounded(
			captured.schedules,
			(entry) => entry.resourceName === name,
		);
		if (schedule) return { kind: "schedule", allow: [] };
		return includesBounded(externalNames, name)
			? { kind: "external", allow: [] }
			: undefined;
	};
	const validDependency = (declaration: PrimitiveDeclaration) => {
		const expected = expectedGrant(declaration.name);
		return (
			expected !== undefined &&
			declaration.kind === expected.kind &&
			declaration.stableId === `${expected.kind}:${declaration.name}` &&
			declaration.dependsOn.length === 0 &&
			(expected.kind === "external"
				? application.externals.matchesDeclaration(
						declaration.name,
						declaration.annotations,
					)
				: expected.kind === "job"
					? hasDisabledJobReplay(declaration.annotations)
					: declaration.annotations.length === 0) &&
			same(declaration.declaredAllow, expected.allow)
		);
	};
	const validateGraph = (graph: AlchemyPrimitiveGraph<Requirements>) => {
		const app = graph.nodes[captured.applicationName];
		if (
			!matches() ||
			graph.bindleName !== captured.bindleName ||
			!app ||
			app.declaration.kind !== source.kind ||
			!same(app.dependencies, allNames)
		)
			return invalid();
		for (let i = 0; i < allNames.length; i++) {
			const name = allNames[i];
			if (name === undefined) return invalid();
			const node = graph.nodes[name];
			if (
				!node ||
				node.dependencies.length ||
				!validDependency(node.declaration)
			)
				return invalid();
		}
		const nodes = Object.entries(graph.nodes);
		for (let i = 0; i < nodes.length; i++) {
			const entry = nodes[i];
			if (entry === undefined) return invalid();
			const name = entry[0];
			const row = entry[1];
			if (
				((row.declaration.kind === "topic" ||
					row.declaration.kind === "queue" ||
					row.declaration.kind === "data" ||
					row.declaration.kind === "kv" ||
					row.declaration.kind === "bucket" ||
					row.declaration.kind === "job" ||
					row.declaration.kind === "schedule" ||
					row.declaration.kind === "external") &&
					!includesBounded(allNames, name)) ||
				(name !== captured.applicationName &&
					someBounded(row.dependencies, (dependency) =>
						includesBounded(allNames, dependency),
					))
			)
				return invalid();
		}
	};
	const withoutDependencies = (
		input: AlchemyPrimitiveInput<RivetHttpEntrypoint, Requirements>,
	) => {
		if (
			input.entrypoint !== application.application.http.entrypoint ||
			input.bindleName !== captured.bindleName ||
			!matches() ||
			!same(Object.keys(input.dependencyDeclarations), allNames) ||
			!same(
				input.declaration.dependsOn,
				mapBounded(allNames, (name) => {
					const expected = expectedGrant(name);
					if (!expected) return invalid();
					return expected.kind;
				}),
			) ||
			someBounded(allNames, (name) => {
				const dependency = input.dependencyDeclarations[name];
				return dependency === undefined || !validDependency(dependency);
			})
		)
			return invalid();
		return {
			...input,
			declaration: { ...input.declaration, dependsOn: [] },
			dependencyDeclarations: Object.freeze({}),
		};
	};
	const appMapper = (
		kind: "api" | "web" | "service" | "ui",
	): AlchemyPrimitiveMapper<
		RivetHttpEntrypoint,
		Requirements,
		Providers | Services | Stack
	> =>
		Object.freeze({
			resourceTypes: base[kind].resourceTypes,
			operations: base[kind].operations,
			annotations: base[kind].annotations,
			bindsEntrypoint: true,
			validateGraph,
			limitations: Object.freeze([
				"Only captured application and resource dependencies share this verified pool.",
			]),
			validate: (
				input: AlchemyPrimitiveInput<RivetHttpEntrypoint, Requirements>,
			) => {
				base[kind].validate(withoutDependencies(input));
			},
			build: (input: BuildInput) => {
				base[kind].validate(withoutDependencies(input));
				const primary = input.dependencies[owner];
				if (!primary || !same(Object.keys(input.dependencies), allNames))
					return invalid();
				return Effect.succeed({
					primary,
					resources: [],
					sharedDependency: owner,
					boundDependencies: allNames,
					boundEntrypoint: application.application.http.entrypoint,
				});
			},
		});
	const dependencyMapper = (
		kind: "topic" | "queue" | "data" | "kv" | "bucket" | "job" | "schedule",
	): AlchemyPrimitiveMapper<
		RivetHttpEntrypoint,
		Requirements,
		Providers | Services | Stack
	> =>
		Object.freeze({
			resourceTypes:
				externalMappers?.[source.kind]?.resourceTypes ??
				Object.freeze(["Rivet.DurableObject"]),
			buildAfter: (
				_graph: AlchemyPrimitiveGraph<Requirements>,
				declaration: PrimitiveDeclaration,
			) =>
				externalMappers === undefined
					? []
					: declaration.name === owner
						? externalNames
						: [owner],
			operations: Object.freeze(
				kind === "topic"
					? filterBounded(["publish", "subscribe"], (op) =>
							someBounded(captured.topics, ({ grant }) =>
								op === "publish"
									? grant.publish
									: grant.subscriptions.length > 0,
							),
						)
					: kind === "queue"
						? filterBounded(["enqueue", "dequeue"] as const, (op) =>
								someBounded(captured.queues, ({ queue }) =>
									includesBounded(queue.allow, op),
								),
							)
						: kind === "data"
							? filterBounded(["read", "write"] as const, (op) =>
									someBounded(captured.documents, ({ grant }) =>
										includesBounded(grant.allow, op),
									),
								)
							: kind === "kv"
								? filterBounded(["get", "set", "delete"] as const, (op) =>
										someBounded(captured.kv, ({ grant }) =>
											includesBounded(grant.allow, op),
										),
									)
								: kind === "schedule"
									? []
									: kind === "job"
										? ["submit"]
										: filterBounded(
												["read", "write", "delete"] as const,
												(op) =>
													someBounded(captured.buckets, ({ grant }) =>
														includesBounded(grant.allow, op),
													),
											),
			),
			annotations: Object.freeze(kind === "job" ? ["hobo:session-replay"] : []),
			bindsEntrypoint: false,
			validateGraph,
			limitations:
				kind === "schedule"
					? Object.freeze([
							"Recurring schedules require at least five seconds and do not support explicit starts or jitter.",
							"Cron uses UTC with numeric, wildcard or wildcard-step minute, hour and month fields.",
							"Day-of-month 1–31 or weekday 0–6 may use numeric or wildcard-step values, but not both; impossible dates are denied.",
							"Weekdays also accept SUN, MON, TUE, WED, THU, FRI and SAT.",
							"Weekday numeric or uppercase named ranges must ascend; mixed endpoints are unsupported.",
							"Pricing must cover scheduled activity; individual registrations do not perform budget admission.",
						])
					: kind === "job"
						? Object.freeze([
								"Job completion is not reported; verified delivery can recover a lost receipt.",
								"Native delivery may retry; handlers must tolerate repeated execution.",
								"Pricing must cover the shared pool and job activity; submissions do not perform budget admission.",
								"Enabled session replay is unsupported.",
							])
						: kind === "kv"
							? Object.freeze([
									"The resource shares the verified application pool and its bounded application runtime.",
									"Reported operations are the union of the captured resources; each resource is limited to its declared grants.",
									"The synchronous WASI key-value store is not implemented.",
								])
							: kind === "bucket"
								? Object.freeze([
										"Bucket bodies are limited to 20,480 bytes; events, presigned URLs, streaming and synchronous WASI blobstore access are unsupported.",
										"Each resource is limited to its declared grants and requires host-attested namespace isolation.",
									])
								: Object.freeze([
										"The resource shares the verified application pool and its bounded application runtime.",
										"Reported operations are the union of the captured resources; each resource is limited to its declared grants.",
									]),
			validate: (
				input: AlchemyPrimitiveInput<RivetHttpEntrypoint, Requirements>,
			) => {
				if (
					!matches() ||
					input.bindleName !== captured.bindleName ||
					input.declaration.kind !== kind ||
					!validDependency(input.declaration) ||
					input.entrypoint !== undefined ||
					Object.keys(input.dependencyDeclarations).length
				)
					return invalid();
			},
			build: (input: BuildInput) => {
				if (
					!matches() ||
					input.bindleName !== captured.bindleName ||
					input.declaration.kind !== kind ||
					!validDependency(input.declaration) ||
					input.entrypoint !== undefined ||
					Object.keys(input.dependencyDeclarations).length ||
					Object.keys(input.dependencies).length
				)
					return invalid();
				if (input.declaration.name !== owner) {
					const primary = input.priorPrimitives?.[owner];
					if (!primary) return invalid();
					return Effect.succeed({
						primary,
						resources: [],
						sharedPrimitive: owner,
						boundDependencies: [],
					});
				}
				if (externalMappers !== undefined) {
					const appNode = input.graph?.nodes[captured.applicationName];
					const mapper = externalMappers[source.kind];
					if (!appNode || !mapper) return invalid();
					const dependencies: Record<
						string,
						import("alchemy/Resource").ResourceLike
					> = Object.create(null);
					const dependencyDeclarations: Record<string, PrimitiveDeclaration> =
						Object.create(null);
					for (const name of externalNames) {
						const resource = input.priorPrimitives?.[name];
						const declaration = input.priorDeclarations?.[name];
						if (!resource || !declaration || !validDependency(declaration))
							return invalid();
						dependencies[name] = resource;
						dependencyDeclarations[name] = declaration;
					}
					return mapper
						.build({
							bindleName: input.bindleName,
							requirements: input.requirements,
							declaration: {
								...appNode.declaration,
								dependsOn: mapBounded(externalNames, () => "external"),
							},
							entrypoint: application.application.http.entrypoint,
							dependencyDeclarations,
							bindingDependencies: {},
							dependencies,
						})
						.pipe(
							Effect.map((mapped) => {
								if (mapped.primary === undefined) return invalid();
								return {
									primary: mapped.primary,
									resources: mapped.resources,
									boundDependencies: [],
								};
							}),
						);
				}
				const declaration: PrimitiveDeclaration = {
					kind: source.kind,
					name: captured.applicationName,
					stableId: `${source.kind}:${captured.applicationName}`,
					declaredAllow: [],
					dependsOn: [],
					annotations: [],
				};
				return base[source.kind]
					.build({
						bindleName: input.bindleName,
						requirements: input.requirements,
						declaration,
						entrypoint: application.application.http.entrypoint,
						dependencyDeclarations: {},
						dependencies: {},
					})
					.pipe(
						Effect.map((mapped) => ({
							primary: mapped.primary,
							resources: mapped.resources,
							boundDependencies: [],
						})),
					);
			},
		});
	const mappers: Record<
		"api" | "web" | "service" | "ui",
		AlchemyPrimitiveMapper<
			RivetHttpEntrypoint,
			Requirements,
			Providers | Services | Stack
		>
	> &
		Partial<
			Record<
				"topic" | "queue" | "data" | "kv" | "bucket" | "job" | "schedule",
				AlchemyPrimitiveMapper<
					RivetHttpEntrypoint,
					Requirements,
					Providers | Services | Stack
				>
			>
		> = {
		api: appMapper("api"),
		web: appMapper("web"),
		service: appMapper("service"),
		ui: appMapper("ui"),
	};
	if (captured.topics.length > 0) mappers.topic = dependencyMapper("topic");
	if (captured.queues.length > 0) mappers.queue = dependencyMapper("queue");
	if (captured.documents.length > 0) mappers.data = dependencyMapper("data");
	if (captured.kv.length > 0) mappers.kv = dependencyMapper("kv");
	if (captured.buckets.length > 0) mappers.bucket = dependencyMapper("bucket");
	if (captured.jobs.length > 0) mappers.job = dependencyMapper("job");
	if (captured.schedules.length > 0)
		mappers.schedule = dependencyMapper("schedule");
	return Object.freeze(mappers);
}
/* oxlint-enable anti-slop/no-runtime-typeof */
