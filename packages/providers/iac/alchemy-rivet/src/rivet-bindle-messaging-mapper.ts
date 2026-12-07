/* oxlint-disable anti-slop/no-runtime-typeof */
import { types } from "node:util";
import type { Providers } from "@alchemy.run/rivet";
import {
	AlchemyIacError,
	type AlchemyPrimitiveGraph,
	type AlchemyPrimitiveInput,
	type AlchemyPrimitiveMapper,
	type PrimitiveDeclaration,
} from "@hobo/iac-alchemy";
import * as Effect from "effect/Effect";
import { bindRivetHttpSource } from "./rivet.js";
import {
	inspectRivetBindleMessagingApplication,
	type RivetBindleMessagingApplication,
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
	createRivetMultiPoolPrimitiveMappers,
	type RivetPoolSource,
} from "./rivet-multi.js";
import type { RivetHttpEntrypoint } from "./rivet-runtime.js";

export interface RivetBindleMessagingMapperOptions
	extends RivetPoolSource<RivetHttpEntrypoint> {
	readonly application: RivetBindleMessagingApplication;
	readonly verifyPool: (
		claim: RivetPoolSource<RivetHttpEntrypoint> & {
			readonly application: RivetBindleMessagingApplication;
			readonly documentBindings: readonly import("./rivet-http-document.js").RivetDocumentRecordBinding[];
			readonly kvBindings: readonly import("./rivet-kv-record.js").RivetKvRecordBinding[];
			readonly bucketBindings: readonly import("./rivet-bucket-record.js").RivetBucketRecordBinding[];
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
export function createRivetBindleMessagingMappers<Requirements>(
	options: RivetBindleMessagingMapperOptions,
): Readonly<
	Record<
		"api" | "web" | "service" | "ui",
		AlchemyPrimitiveMapper<RivetHttpEntrypoint, Requirements, Providers>
	> &
		Partial<
			Record<
				"data" | "queue" | "topic" | "kv" | "bucket",
				AlchemyPrimitiveMapper<RivetHttpEntrypoint, Requirements, Providers>
			>
		>
> {
	type BuildInput = Parameters<
		AlchemyPrimitiveMapper<
			RivetHttpEntrypoint,
			Requirements,
			Providers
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
	const names = Object.freeze(sortedBounded(unsortedNames));
	const owner = names[0];
	if (
		!owner ||
		someBounded(
			names,
			(name, index) => index > 0 && name === names[index - 1],
		) ||
		source.resourceName !== captured.applicationName
	)
		return invalid();
	const matches = () => {
		try {
			const registry = inspectRivetRegistry(source.registry);
			const app = application.application;
			return (
				inspectRivetBindleMessagingApplication(application) === captured &&
				source.binding === app.http &&
				source.actorName === app.http.actorName &&
				source.sourceFence.environmentDigest === app.bus.semanticDigest &&
				registry?.names.length ===
					2 +
						captured.queues.length +
						captured.documents.length +
						captured.kv.length +
						captured.buckets.length &&
				registry.actor(app.http.actorName) === app.http.actor &&
				registry.actor(app.bus.actorName) === app.bus.actor &&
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
				)
			);
		} catch {
			return false;
		}
	};
	const base = createRivetMultiPoolPrimitiveMappers<
		RivetHttpEntrypoint,
		Requirements
	>([pool], (entry) => {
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
							documentBindings: captured.documents,
							kvBindings: captured.kv,
							bucketBindings: captured.buckets,
						}),
					),
				) && matches()
			);
		} catch {
			return false;
		}
	});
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
		return bucket ? { kind: "bucket", allow: bucket.grant.allow } : undefined;
	};
	const validDependency = (declaration: PrimitiveDeclaration) => {
		const expected = expectedGrant(declaration.name);
		return (
			expected !== undefined &&
			declaration.kind === expected.kind &&
			declaration.stableId === `${expected.kind}:${declaration.name}` &&
			declaration.dependsOn.length === 0 &&
			declaration.annotations.length === 0 &&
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
			!same(app.dependencies, names)
		)
			return invalid();
		for (let i = 0; i < names.length; i++) {
			const name = names[i];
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
					row.declaration.kind === "bucket") &&
					!includesBounded(names, name)) ||
				(name !== captured.applicationName &&
					someBounded(row.dependencies, (dependency) =>
						includesBounded(names, dependency),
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
			!same(Object.keys(input.dependencyDeclarations), names) ||
			!same(
				input.declaration.dependsOn,
				mapBounded(names, (name) => {
					const expected = expectedGrant(name);
					if (!expected) return invalid();
					return expected.kind;
				}),
			) ||
			someBounded(names, (name) => {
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
	): AlchemyPrimitiveMapper<RivetHttpEntrypoint, Requirements, Providers> =>
		Object.freeze({
			resourceTypes: base[kind].resourceTypes,
			operations: base[kind].operations,
			annotations: base[kind].annotations,
			bindsEntrypoint: true,
			validateGraph,
			limitations: Object.freeze([
				"Only the captured application and its named topic, queue, document, key-value and bucket dependencies share this verified pool.",
			]),
			validate: (
				input: AlchemyPrimitiveInput<RivetHttpEntrypoint, Requirements>,
			) => {
				base[kind].validate(withoutDependencies(input));
			},
			build: (input: BuildInput) => {
				base[kind].validate(withoutDependencies(input));
				const primary = input.dependencies[owner];
				if (!primary || !same(Object.keys(input.dependencies), names))
					return invalid();
				return Effect.succeed({
					primary,
					resources: [],
					sharedDependency: owner,
					boundDependencies: names,
					boundEntrypoint: application.application.http.entrypoint,
				});
			},
		});
	const dependencyMapper = (
		kind: "topic" | "queue" | "data" | "kv" | "bucket",
	): AlchemyPrimitiveMapper<RivetHttpEntrypoint, Requirements, Providers> =>
		Object.freeze({
			resourceTypes: Object.freeze(["Rivet.DurableObject"]),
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
								: filterBounded(["read", "write", "delete"] as const, (op) =>
										someBounded(captured.buckets, ({ grant }) =>
											includesBounded(grant.allow, op),
										),
									),
			),
			annotations: Object.freeze([]),
			bindsEntrypoint: false,
			validateGraph,
			limitations:
				kind === "kv"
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
		AlchemyPrimitiveMapper<RivetHttpEntrypoint, Requirements, Providers>
	> &
		Partial<
			Record<
				"topic" | "queue" | "data" | "kv" | "bucket",
				AlchemyPrimitiveMapper<RivetHttpEntrypoint, Requirements, Providers>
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
	return Object.freeze(mappers);
}
/* oxlint-enable anti-slop/no-runtime-typeof */
