/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type -- Host capabilities cross a provider boundary. */
import { types } from "node:util";
import type { Providers } from "@alchemy.run/rivet";
import type {
	AlchemyPrimitiveGraph,
	AlchemyPrimitiveInput,
	AlchemyPrimitiveMapper,
	PrimitiveDeclaration,
} from "@hobo/iac-alchemy/bindle-contract";
import { AlchemyIacError } from "@hobo/iac-alchemy/errors";
import * as Effect from "effect/Effect";
import { bindRivetHttpSource } from "./rivet.js";
import {
	inspectRivetRegistry,
	isRivetSynchronousTrue,
} from "./rivet-composition-support.js";
import {
	createRivetMultiPoolPrimitiveMappers,
	type RivetPoolSource,
} from "./rivet-multi.js";
import type { RivetHttpEntrypoint } from "./rivet-runtime.js";
import {
	capturedTopics,
	fields,
	invalid,
	isRivetHttpTopicBusApplication as matchesApplication,
	type RivetHttpTopicBusApplication,
} from "./rivet-topic-application.js";

export {
	bindRivetBindleTopicEntrypoint,
	createRivetBindleTopicBusApplication,
	createRivetHttpTopicBusApplication,
	isRivetHttpTopicBusApplication,
	type RivetBindleTopicBusApplicationOptions,
	type RivetHttpHandlerEntrypoint,
	type RivetHttpTopicBusApplication,
	type RivetHttpTopicBusApplicationOptions,
} from "./rivet-topic-application.js";

const isProxy = types.isProxy;
const apply = Reflect.apply;
export interface RivetHttpTopicBusPoolClaim
	extends RivetPoolSource<RivetHttpEntrypoint> {
	readonly application: RivetHttpTopicBusApplication;
}
export interface RivetHttpTopicBusMapperOptions
	extends RivetPoolSource<RivetHttpEntrypoint> {
	readonly application: RivetHttpTopicBusApplication;
	readonly verifyPool: (claim: RivetHttpTopicBusPoolClaim) => boolean;
}
type HttpMapper<Requirements> = AlchemyPrimitiveMapper<
	RivetHttpEntrypoint,
	Requirements,
	Providers
> & {
	readonly validate: (
		input: AlchemyPrimitiveInput<RivetHttpEntrypoint, Requirements>,
	) => void;
};
export type RivetHttpTopicBusMappers<Requirements> = Readonly<
	Record<"api" | "web" | "service" | "ui", HttpMapper<Requirements>>
>;

export function createRivetHttpTopicBusMappers<Requirements>(
	input: RivetHttpTopicBusMapperOptions,
): RivetHttpTopicBusMappers<Requirements> {
	const data = fields(input, [
		"application",
		"source",
		"poolDigest",
		"isolationDigest",
		"poolHost",
		"verifyPool",
	]);
	if (
		!matchesApplication(data.application) ||
		typeof data.verifyPool !== "function" ||
		isProxy(data.verifyPool) ||
		typeof data.poolDigest !== "string" ||
		typeof data.isolationDigest !== "string" ||
		typeof data.poolHost !== "object" ||
		data.poolHost === null ||
		isProxy(data.poolHost)
	)
		throw new AlchemyIacError(
			"RIVET_POOL_UNVERIFIED",
			"a verified application and pool are required",
		);
	const application = data.application;
	const source = bindRivetHttpSource(
		data.source as RivetPoolSource<RivetHttpEntrypoint>["source"],
	);
	const pool = Object.freeze({
		source,
		poolDigest: data.poolDigest,
		isolationDigest: data.isolationDigest,
		poolHost: data.poolHost as RivetPoolSource<RivetHttpEntrypoint>["poolHost"],
	});
	const verifyPool = data.verifyPool;
	const matches = (entry: RivetPoolSource<RivetHttpEntrypoint>) => {
		try {
			const registry = inspectRivetRegistry(source.registry);
			return (
				matchesApplication(application) &&
				entry.source.binding === application.http &&
				entry.source.registry === source.registry &&
				entry.source.actorName === application.http.actorName &&
				entry.source.sourceFence.environmentDigest ===
					application.bus.semanticDigest &&
				registry?.names.length === 2 &&
				registry.actor(application.http.actorName) === application.http.actor &&
				registry.actor(application.bus.actorName) === application.bus.actor
			);
		} catch {
			return false;
		}
	};
	const mappers = createRivetMultiPoolPrimitiveMappers<
		RivetHttpEntrypoint,
		Requirements
	>([pool], (entry) => {
		if (!matches(entry)) return false;
		try {
			return (
				isRivetSynchronousTrue(
					apply(verifyPool, undefined, [
						Object.freeze({ ...entry, application }),
					]),
				) && matches(entry)
			);
		} catch {
			return false;
		}
	});
	const describe = (
		mapper: HttpMapper<Requirements>,
	): HttpMapper<Requirements> => {
		const prior = mapper.limitations ?? [];
		if (isProxy(prior) || !Array.isArray(prior) || prior.length > 256)
			return invalid("mapper limitations are invalid");
		const limits: string[] = [];
		for (let i = 0; i < prior.length; i++) {
			const item = Object.getOwnPropertyDescriptor(prior, String(i));
			if (
				!item ||
				!Object.hasOwn(item, "value") ||
				typeof item.value !== "string"
			)
				return invalid("mapper limitations are invalid");
			Object.defineProperty(limits, String(i), {
				value: item.value,
				writable: true,
				configurable: true,
				enumerable: true,
			});
		}
		Object.defineProperty(limits, String(limits.length), {
			value:
				"The colocated durable bus is asynchronous; Bindle topic and WIT queue dependencies are not mapped by this composition.",
			writable: true,
			configurable: true,
			enumerable: true,
		});
		return Object.freeze({ ...mapper, limitations: Object.freeze(limits) });
	};
	return Object.freeze({
		api: describe(mappers.api),
		web: describe(mappers.web),
		service: describe(mappers.service),
		ui: describe(mappers.ui),
	});
}

export function createRivetBindleTopicBusMappers<Requirements>(
	input: RivetHttpTopicBusMapperOptions,
): Readonly<
	Record<
		"api" | "web" | "service" | "ui" | "topic",
		AlchemyPrimitiveMapper<RivetHttpEntrypoint, Requirements, Providers>
	>
> {
	const data = fields(input, [
		"application",
		"source",
		"poolDigest",
		"isolationDigest",
		"poolHost",
		"verifyPool",
	]);
	// SAFETY: the source parser validates and captures every field before invoking its verifier.
	const source = bindRivetHttpSource(
		data.source as RivetHttpTopicBusMapperOptions["source"],
	);
	const optionsRaw: unknown = Object.freeze({ ...data, source });
	// SAFETY: the base mapper validates the captured application, pool and callback.
	const options = optionsRaw as RivetHttpTopicBusMapperOptions;
	const base = createRivetHttpTopicBusMappers<Requirements>(options);
	const application = options.application;
	const captured = capturedTopics(application);
	if (
		captured === undefined ||
		captured.grants.length === 0 ||
		source.resourceName !== captured.applicationName
	)
		return invalid("a Bindle application with named topics is required");
	const names = captured.grants.map((grant) => grant.resourceName).sort();
	const sourceKind = source.kind;
	const owner = names[0];
	if (owner === undefined) return invalid("a topic owner is required");
	const matchesNames = (
		actual: readonly string[],
		expected: readonly string[],
	) =>
		actual.length === expected.length &&
		[...actual].sort().every((name, index) => name === expected[index]);
	const validateGraph = (graph: AlchemyPrimitiveGraph<Requirements>) => {
		if (
			!matchesApplication(application) ||
			graph.bindleName !== captured.bindleName
		)
			return invalid("the Bindle topic application is no longer verified");
		const app = graph.nodes[captured.applicationName];
		if (
			app === undefined ||
			app.declaration.kind !== sourceKind ||
			!matchesNames(app.dependencies, names)
		)
			return invalid(
				"the application topic graph does not match the bound runtime",
			);
		const declaredTopics = Object.entries(graph.nodes)
			.filter(([, row]) => row.declaration.kind === "topic")
			.map(([key]) => key)
			.sort();
		if (!matchesNames(declaredTopics, names))
			return invalid("the topic declarations do not match the bound runtime");
		for (const { resourceName, grant } of captured.grants) {
			const topic = graph.nodes[resourceName];
			const allowed = [
				...(grant.publish ? ["publish"] : []),
				...(grant.subscriptions.length ? ["subscribe"] : []),
			].sort();
			if (
				topic === undefined ||
				topic.dependencies.length !== 0 ||
				topic.declaration.annotations.length !== 0 ||
				!matchesNames(topic.declaration.declaredAllow, allowed)
			)
				return invalid("a topic declaration does not match its runtime grant");
		}
		for (const [key, row] of Object.entries(graph.nodes))
			if (
				key !== captured.applicationName &&
				row.dependencies.some((dependency) => names.includes(dependency))
			)
				return invalid("a topic is bound to another application");
	};
	const withoutDependencies = (
		input: AlchemyPrimitiveInput<RivetHttpEntrypoint, Requirements>,
	) => ({
		...input,
		declaration: { ...input.declaration, dependsOn: [] },
		dependencyDeclarations: Object.freeze({}),
	});
	const appMapper = (
		kind: "api" | "web" | "service" | "ui",
	): AlchemyPrimitiveMapper<RivetHttpEntrypoint, Requirements, Providers> =>
		Object.freeze<
			AlchemyPrimitiveMapper<RivetHttpEntrypoint, Requirements, Providers>
		>({
			resourceTypes: base[kind].resourceTypes,
			operations: base[kind].operations,
			annotations: base[kind].annotations,
			bindsEntrypoint: true,
			limitations: Object.freeze([
				"Only the captured application and its named asynchronous topics are bound; other dependencies require a separate mapping.",
			]),
			validateGraph,
			validate: (input) => base[kind].validate(withoutDependencies(input)),
			build: (input) => {
				base[kind].validate(withoutDependencies(input));
				const primary = input.dependencies[owner];
				if (primary === undefined)
					return invalid("the shared topic resource is missing");
				return Effect.succeed({
					primary,
					resources: [],
					sharedDependency: owner,
					boundDependencies: [...names],
					boundEntrypoint: application.http.entrypoint,
				});
			},
		});
	const topic: AlchemyPrimitiveMapper<
		RivetHttpEntrypoint,
		Requirements,
		Providers
	> = Object.freeze<
		AlchemyPrimitiveMapper<RivetHttpEntrypoint, Requirements, Providers>
	>({
		resourceTypes: Object.freeze(["Rivet.DurableObject"]),
		operations: Object.freeze(["publish", "subscribe"]),
		annotations: Object.freeze([]),
		bindsEntrypoint: false,
		validateGraph,
		limitations: Object.freeze([
			"Named asynchronous topics share the application's verified Rivet durable bus; journals are provisioned at application startup.",
		]),
		build: (input) => {
			if (!names.includes(input.declaration.name))
				return invalid("the topic was not captured by the application");
			if (input.declaration.name !== owner) {
				const primary = input.priorPrimitives?.[owner];
				if (primary === undefined)
					return invalid("the shared topic owner is missing");
				return Effect.succeed({
					primary,
					resources: [],
					sharedPrimitive: owner,
					boundDependencies: [],
				});
			}
			const declaration: PrimitiveDeclaration = {
				kind: sourceKind,
				name: captured.applicationName,
				stableId: `${sourceKind}:${captured.applicationName}`,
				declaredAllow: [],
				dependsOn: [],
				annotations: [],
			};
			return base[sourceKind]
				.build({
					bindleName: input.bindleName,
					requirements: input.requirements,
					declaration,
					entrypoint: application.http.entrypoint,
					dependencyDeclarations: {},
					dependencies: {},
					bindingDependencies: {},
				})
				.pipe(
					Effect.map((mapped) => {
						if (mapped.binding !== undefined)
							return invalid("the topic owner requires a native resource");
						return {
							primary: mapped.primary,
							resources: mapped.resources,
							boundDependencies: [],
						};
					}),
				);
		},
	});
	return Object.freeze({
		api: appMapper("api"),
		web: appMapper("web"),
		service: appMapper("service"),
		ui: appMapper("ui"),
		topic,
	});
}
/* oxlint-enable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type */
