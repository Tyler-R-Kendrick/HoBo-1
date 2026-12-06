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
	inspectRivetRegistry,
	isRivetSynchronousTrue,
} from "./rivet-composition-support.js";
import {
	isRivetHttpWitQueueApplication,
	type RivetHttpWitQueueApplication,
	type RivetQueueHttpEntrypoint,
} from "./rivet-http-wit-queue.js";
import {
	createRivetMultiPoolPrimitiveMappers,
	type RivetPoolSource,
} from "./rivet-multi.js";
import type { RivetHttpEntrypoint } from "./rivet-runtime.js";

type QueueMapperBuildInput<Requirements> = Parameters<
	AlchemyPrimitiveMapper<RivetHttpEntrypoint, Requirements, Providers>["build"]
>[0];

export interface RivetHttpWitQueueMapperOptions
	extends RivetPoolSource<RivetQueueHttpEntrypoint> {
	readonly bindleName: string;
	readonly application: RivetHttpWitQueueApplication;
	readonly verifyPool: (
		claim: RivetPoolSource<RivetQueueHttpEntrypoint> & {
			readonly application: RivetHttpWitQueueApplication;
		},
	) => boolean;
}

export function createRivetHttpWitQueueMappers<Requirements>(
	options: RivetHttpWitQueueMapperOptions,
): Readonly<
	Record<
		"api" | "web" | "service" | "ui" | "queue",
		AlchemyPrimitiveMapper<RivetHttpEntrypoint, Requirements, Providers>
	>
> {
	const names = [
		"application",
		"bindleName",
		"source",
		"poolDigest",
		"isolationDigest",
		"poolHost",
		"verifyPool",
	];
	if (
		typeof options !== "object" ||
		options === null ||
		types.isProxy(options) ||
		(Object.getPrototypeOf(options) !== Object.prototype &&
			Object.getPrototypeOf(options) !== null) ||
		Reflect.ownKeys(options).length !== names.length
	)
		throw new AlchemyIacError(
			"RIVET_POOL_UNVERIFIED",
			"pool options must be own data",
		);
	for (const name of names) {
		const field = Object.getOwnPropertyDescriptor(options, name);
		if (field?.enumerable !== true || !Object.hasOwn(field, "value"))
			throw new AlchemyIacError(
				"RIVET_POOL_UNVERIFIED",
				"pool options must be own data",
			);
	}
	const {
		application,
		bindleName,
		poolDigest,
		isolationDigest,
		poolHost,
		verifyPool,
	} = options;
	if (
		!isRivetHttpWitQueueApplication(application) ||
		typeof bindleName !== "string" ||
		!/^[A-Za-z0-9._:-]{1,128}$/u.test(bindleName) ||
		typeof verifyPool !== "function" ||
		types.isProxy(verifyPool)
	)
		throw new AlchemyIacError(
			"RIVET_POOL_UNVERIFIED",
			"a verified queue application and pool are required",
		);
	const source = bindRivetHttpSource(options.source);
	const pool = Object.freeze({ source, poolDigest, isolationDigest, poolHost });
	const matches = () => {
		try {
			const registry = inspectRivetRegistry(source.registry);
			return (
				isRivetHttpWitQueueApplication(application) &&
				source.binding === application.http &&
				source.resourceName === application.http.actorName &&
				source.sourceFence.environmentDigest ===
					application.queue.semanticDigest &&
				registry?.names.length === 2 &&
				registry.actor(application.http.actorName) === application.http.actor &&
				registry.actor(application.queue.actorName) === application.queue.actor
			);
		} catch {
			return false;
		}
	};
	const base = createRivetMultiPoolPrimitiveMappers<
		RivetQueueHttpEntrypoint,
		Requirements
	>([pool], (entry) => {
		if (
			!matches() ||
			entry.source.binding !== application.http ||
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
	const applicationName = source.resourceName;
	const queueName = application.queue.actorName;
	const namesEqual = (left: readonly string[], right: readonly string[]) =>
		left.length === right.length &&
		left.every((item) => right.includes(item)) &&
		right.every((item) => left.includes(item));
	const validateGraph = (graph: AlchemyPrimitiveGraph<Requirements>) => {
		const app = graph.nodes[applicationName];
		const queue = graph.nodes[queueName];
		if (
			!matches() ||
			graph.bindleName !== bindleName ||
			app === undefined ||
			app.declaration.kind !== source.kind ||
			!namesEqual(app.dependencies, [queueName]) ||
			queue === undefined ||
			queue.declaration.kind !== "queue" ||
			queue.dependencies.length !== 0 ||
			queue.declaration.annotations.length !== 0 ||
			!namesEqual(queue.declaration.declaredAllow, application.queue.allow)
		)
			throw new AlchemyIacError(
				"BINDLE_GRAPH_UNSUPPORTED",
				"the queue and application graph does not match the verified runtime",
			);
		for (const [name, row] of Object.entries(graph.nodes))
			if (
				(row.declaration.kind === "queue" && name !== queueName) ||
				(name !== applicationName && row.dependencies.includes(queueName))
			)
				throw new AlchemyIacError(
					"BINDLE_GRAPH_UNSUPPORTED",
					"the queue is bound to another resource",
				);
	};
	const validQueue = (declaration: PrimitiveDeclaration) =>
		declaration.kind === "queue" &&
		declaration.name === queueName &&
		declaration.stableId === `queue:${queueName}` &&
		declaration.dependsOn.length === 0 &&
		declaration.annotations.length === 0 &&
		namesEqual(declaration.declaredAllow, application.queue.allow);
	const validateQueue = (
		input: AlchemyPrimitiveInput<RivetHttpEntrypoint, Requirements>,
	) => {
		if (
			!matches() ||
			input.bindleName !== bindleName ||
			!validQueue(input.declaration) ||
			input.entrypoint !== undefined ||
			Object.keys(input.dependencyDeclarations).length !== 0
		)
			throw new AlchemyIacError(
				"BINDLE_GRAPH_UNSUPPORTED",
				"the queue does not match the verified runtime",
			);
	};
	const withoutDependencies = (
		input: AlchemyPrimitiveInput<RivetHttpEntrypoint, Requirements>,
	) => {
		if (input.entrypoint !== application.http.entrypoint)
			throw new AlchemyIacError(
				"RIVET_SOURCE_MISMATCH",
				"the application entrypoint does not match its runtime",
			);
		return {
			...input,
			entrypoint: application.http.entrypoint,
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
			limitations: Object.freeze([
				"Only the captured application and its one queue dependency are bound in this pool.",
			]),
			validateGraph,
			validate: (
				input: AlchemyPrimitiveInput<RivetHttpEntrypoint, Requirements>,
			) => {
				const dependency = input.dependencyDeclarations[queueName];
				if (
					!matches() ||
					input.bindleName !== bindleName ||
					!namesEqual(input.declaration.dependsOn, ["queue"]) ||
					!namesEqual(Object.keys(input.dependencyDeclarations), [queueName]) ||
					dependency === undefined ||
					!validQueue(dependency)
				)
					throw new AlchemyIacError(
						"BINDLE_GRAPH_UNSUPPORTED",
						"the application queue dependency does not match its runtime",
					);
				base[kind].validate(withoutDependencies(input));
			},
			build: (input: QueueMapperBuildInput<Requirements>) => {
				const dependency = input.dependencyDeclarations[queueName];
				if (
					!matches() ||
					input.bindleName !== bindleName ||
					!namesEqual(input.declaration.dependsOn, ["queue"]) ||
					!namesEqual(Object.keys(input.dependencyDeclarations), [queueName]) ||
					dependency === undefined ||
					!validQueue(dependency) ||
					!namesEqual(Object.keys(input.dependencies), [queueName])
				)
					throw new AlchemyIacError(
						"BINDLE_GRAPH_UNSUPPORTED",
						"the application queue dependency does not match its runtime",
					);
				base[kind].validate(withoutDependencies(input));
				const primary = input.dependencies[queueName];
				if (primary === undefined)
					throw new AlchemyIacError(
						"BINDLE_GRAPH_UNSUPPORTED",
						"the shared queue resource is missing",
					);
				return Effect.succeed({
					primary,
					resources: [],
					sharedDependency: queueName,
					boundDependencies: [queueName],
					boundEntrypoint: application.http.entrypoint,
				});
			},
		});
	const queue: AlchemyPrimitiveMapper<
		RivetHttpEntrypoint,
		Requirements,
		Providers
	> = Object.freeze({
		resourceTypes: Object.freeze(["Rivet.DurableObject"]),
		operations: application.queue.allow,
		annotations: Object.freeze([]),
		bindsEntrypoint: false,
		limitations: Object.freeze([
			"The queue shares the application's verified pool; host fencing, storage bounds and pricing coverage are required.",
		]),
		validateGraph,
		validate: validateQueue,
		build: (input: QueueMapperBuildInput<Requirements>) => {
			validateQueue(input);
			if (Object.keys(input.dependencies).length !== 0)
				throw new AlchemyIacError(
					"BINDLE_GRAPH_UNSUPPORTED",
					"the queue cannot bind dependencies",
				);
			const declaration: PrimitiveDeclaration = {
				kind: source.kind,
				name: applicationName,
				stableId: `${source.kind}:${applicationName}`,
				declaredAllow: [],
				dependsOn: [],
				annotations: [],
			};
			return base[source.kind]
				.build({
					bindleName: input.bindleName,
					requirements: input.requirements,
					declaration,
					entrypoint: application.http.entrypoint,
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
		queue,
	});
}
