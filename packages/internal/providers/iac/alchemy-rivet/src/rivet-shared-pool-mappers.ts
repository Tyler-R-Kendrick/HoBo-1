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
import type { RivetHttpBinding, RivetHttpEntrypoint } from "./rivet-runtime.js";

type Mapper<Requirements> = AlchemyPrimitiveMapper<
	RivetHttpEntrypoint,
	Requirements,
	Providers
>;
type BuildInput<Requirements> = Parameters<Mapper<Requirements>["build"]>[0];
type AppKind = "api" | "web" | "service" | "ui";
export function sharedPoolMappers<
	Entrypoint extends RivetHttpEntrypoint,
	Requirements,
>({
	base,
	bindleName,
	applicationName,
	dependencyName,
	sourceKind,
	entrypoint,
	matches,
	namesEqual,
	validateGraph,
	validDependency,
	dependencyKind,
	label,
	operations,
	annotations,
	limitations = [],
}: {
	base: ReturnType<
		typeof createRivetMultiPoolPrimitiveMappers<Entrypoint, Requirements>
	>;
	bindleName: string;
	applicationName: string;
	dependencyName: string;
	sourceKind: AppKind;
	entrypoint: Entrypoint;
	matches: () => boolean;
	namesEqual: (
		actual: readonly string[],
		expected: readonly string[],
	) => boolean;
	validateGraph: (graph: AlchemyPrimitiveGraph<Requirements>) => void;
	validDependency: (declaration: PrimitiveDeclaration) => boolean;
	dependencyKind: "data" | "job" | "schedule" | "queue";
	label: string;
	operations: readonly string[];
	annotations: readonly string[];
	limitations?: readonly string[];
}) {
	const validateDependency = (
		input: AlchemyPrimitiveInput<RivetHttpEntrypoint, Requirements>,
	) => {
		if (
			!matches() ||
			input.bindleName !== bindleName ||
			!validDependency(input.declaration) ||
			input.entrypoint !== undefined ||
			Object.keys(input.dependencyDeclarations).length !== 0
		)
			throw new AlchemyIacError(
				"BINDLE_GRAPH_UNSUPPORTED",
				`the ${label} does not match the verified runtime`,
			);
	};

	const withoutDependencies = (
		input: AlchemyPrimitiveInput<RivetHttpEntrypoint, Requirements>,
	) => {
		if (input.entrypoint !== entrypoint)
			throw new AlchemyIacError(
				"RIVET_SOURCE_MISMATCH",
				"the application entrypoint does not match its runtime",
			);
		return {
			...input,
			entrypoint: entrypoint,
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
				`Only the captured application and its one ${label} dependency are bound in this pool.`,
			]),
			validateGraph,
			validate: (
				input: AlchemyPrimitiveInput<RivetHttpEntrypoint, Requirements>,
			) => {
				const dependency = input.dependencyDeclarations[dependencyName];
				if (
					!matches() ||
					input.bindleName !== bindleName ||
					!namesEqual(input.declaration.dependsOn, [dependencyKind]) ||
					!namesEqual(Object.keys(input.dependencyDeclarations), [
						dependencyName,
					]) ||
					dependency === undefined ||
					!validDependency(dependency)
				)
					throw new AlchemyIacError(
						"BINDLE_GRAPH_UNSUPPORTED",
						`the application ${label} dependency does not match its runtime`,
					);
				base[kind].validate(withoutDependencies(input));
			},
			build: (input: BuildInput<Requirements>) => {
				const dependency = input.dependencyDeclarations[dependencyName];
				if (
					!matches() ||
					input.bindleName !== bindleName ||
					!namesEqual(input.declaration.dependsOn, [dependencyKind]) ||
					!namesEqual(Object.keys(input.dependencyDeclarations), [
						dependencyName,
					]) ||
					dependency === undefined ||
					!validDependency(dependency) ||
					!namesEqual(Object.keys(input.dependencies), [dependencyName])
				)
					throw new AlchemyIacError(
						"BINDLE_GRAPH_UNSUPPORTED",
						`the application ${label} dependency does not match its runtime`,
					);
				base[kind].validate(withoutDependencies(input));
				const primary = input.dependencies[dependencyName];
				if (primary === undefined)
					throw new AlchemyIacError(
						"BINDLE_GRAPH_UNSUPPORTED",
						`the shared ${label} resource is missing`,
					);
				return Effect.succeed({
					primary,
					resources: [],
					sharedDependency: dependencyName,
					boundDependencies: [dependencyName],
					boundEntrypoint: entrypoint,
				});
			},
		});
	const dependencyMapper: AlchemyPrimitiveMapper<
		RivetHttpEntrypoint,
		Requirements,
		Providers
	> = Object.freeze({
		resourceTypes: Object.freeze(["Rivet.DurableObject"]),
		operations: operations,
		annotations,
		bindsEntrypoint: false,
		limitations: Object.freeze([
			`The ${label} shares the application's verified pool; host fencing, storage bounds and pricing coverage are required.`,
			...limitations,
		]),
		validateGraph,
		validate: validateDependency,
		build: (input: BuildInput<Requirements>) => {
			validateDependency(input);
			if (Object.keys(input.dependencies).length !== 0)
				throw new AlchemyIacError(
					"BINDLE_GRAPH_UNSUPPORTED",
					`the ${label} cannot bind dependencies`,
				);
			const declaration: PrimitiveDeclaration = {
				kind: sourceKind,
				name: applicationName,
				stableId: `${sourceKind}:${applicationName}`,
				declaredAllow: [],
				dependsOn: [],
				annotations: [],
			};
			return base[sourceKind]
				.build({
					bindleName: input.bindleName,
					requirements: input.requirements,
					declaration,
					entrypoint: entrypoint,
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
	return { appMapper, dependencyMapper };
}

export interface HttpPoolOptions<
	Entrypoint extends RivetHttpEntrypoint,
	Application,
> extends RivetPoolSource<Entrypoint> {
	readonly bindleName: string;
	readonly application: Application;
	readonly verifyPool: (
		claim: RivetPoolSource<Entrypoint> & { readonly application: Application },
	) => boolean;
}
type VerifiedPool<Entrypoint extends RivetHttpEntrypoint, Requirements> = {
	source: RivetPoolSource<Entrypoint>["source"];
	matches: () => boolean;
	base: ReturnType<
		typeof createRivetMultiPoolPrimitiveMappers<Entrypoint, Requirements>
	>;
};
export function verifiedHttpPool<
	Entrypoint extends RivetHttpEntrypoint,
	Requirements,
	Application extends { readonly http: RivetHttpBinding<Entrypoint> },
>(
	options: HttpPoolOptions<Entrypoint, Application>,
	verified: (application: Application) => boolean,
	actor: (application: Application) => {
		readonly actorName: string;
		readonly actor: RivetHttpBinding<Entrypoint>["actor"];
		readonly semanticDigest: string;
	},
): VerifiedPool<Entrypoint, Requirements> {
	const { poolHost, poolDigest, isolationDigest, verifyPool, application } =
		options;
	const source = bindRivetHttpSource(options.source);
	const pool = Object.freeze({ source, poolDigest, isolationDigest, poolHost });
	const matches = () => {
		try {
			const registry = inspectRivetRegistry(source.registry);
			return (
				verified(application) &&
				source.binding === application.http &&
				source.resourceName === application.http.actorName &&
				source.sourceFence.environmentDigest ===
					actor(application).semanticDigest &&
				registry?.names.length === 2 &&
				registry.actor(application.http.actorName) === application.http.actor &&
				registry.actor(actor(application).actorName) ===
					actor(application).actor
			);
		} catch {
			return false;
		}
	};
	const base = createRivetMultiPoolPrimitiveMappers<Entrypoint, Requirements>(
		[pool],
		(entry) => {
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
		},
	);
	return { base, matches, source };
}
