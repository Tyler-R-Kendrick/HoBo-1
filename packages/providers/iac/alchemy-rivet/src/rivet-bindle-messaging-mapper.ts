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
		},
	) => boolean;
}
function invalid(): never {
	throw new AlchemyIacError(
		"BINDLE_GRAPH_UNSUPPORTED",
		"the messaging graph does not match the verified application and pool",
	);
}
function same(left: readonly string[], right: readonly string[]): boolean {
	if (left.length !== right.length) return false;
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
		"api" | "web" | "service" | "ui" | "topic" | "queue",
		AlchemyPrimitiveMapper<RivetHttpEntrypoint, Requirements, Providers>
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
	const names = Object.freeze(sortedBounded(unsortedNames));
	const owner = names[0];
	if (
		!owner ||
		captured.topics.length === 0 ||
		captured.queues.length === 0 ||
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
				registry?.names.length === 2 + captured.queues.length &&
				registry.actor(app.http.actorName) === app.http.actor &&
				registry.actor(app.bus.actorName) === app.bus.actor &&
				everyBounded(
					captured.queues,
					({ queue }) => registry.actor(queue.actorName) === queue.actor,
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
					verifyPool(Object.freeze({ ...entry, application })),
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
		return queue ? { kind: "queue", allow: queue.queue.allow } : undefined;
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
					row.declaration.kind === "queue") &&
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
			!matches()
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
				"Only the captured application and its named topic and queue dependencies share this verified pool.",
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
		kind: "topic" | "queue",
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
					: filterBounded(["enqueue", "dequeue"] as const, (op) =>
							someBounded(captured.queues, ({ queue }) =>
								includesBounded(queue.allow, op),
							),
						),
			),
			annotations: Object.freeze([]),
			bindsEntrypoint: false,
			validateGraph,
			limitations: Object.freeze([
				"The resource shares the verified application pool and its bounded messaging runtime.",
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
	return Object.freeze({
		api: appMapper("api"),
		web: appMapper("web"),
		service: appMapper("service"),
		ui: appMapper("ui"),
		topic: dependencyMapper("topic"),
		queue: dependencyMapper("queue"),
	});
}
/* oxlint-enable anti-slop/no-runtime-typeof */
