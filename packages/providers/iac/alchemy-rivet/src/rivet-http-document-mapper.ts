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
import { everyBounded, includesBounded } from "./rivet-bounded-array.js";
import {
	inspectRivetRegistry,
	isRivetSynchronousTrue,
} from "./rivet-composition-support.js";
import {
	isRivetHttpDocumentApplication,
	type RivetDocumentHttpEntrypoint,
	type RivetHttpDocumentApplication,
} from "./rivet-http-document.js";
import {
	createRivetMultiPoolPrimitiveMappers,
	type RivetPoolSource,
} from "./rivet-multi.js";
import type { RivetHttpEntrypoint } from "./rivet-runtime.js";

type DocumentMapperBuildInput<Requirements> = Parameters<
	AlchemyPrimitiveMapper<RivetHttpEntrypoint, Requirements, Providers>["build"]
>[0];

export interface RivetHttpDocumentMapperOptions
	extends RivetPoolSource<RivetDocumentHttpEntrypoint> {
	readonly bindleName: string;
	readonly application: RivetHttpDocumentApplication;
	readonly verifyPool: (
		claim: RivetPoolSource<RivetDocumentHttpEntrypoint> & {
			readonly application: RivetHttpDocumentApplication;
		},
	) => boolean;
}

export function createRivetHttpDocumentMappers<Requirements>(
	options: RivetHttpDocumentMapperOptions,
): Readonly<
	Record<
		"api" | "web" | "service" | "ui" | "data",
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
		!isRivetHttpDocumentApplication(application) ||
		typeof bindleName !== "string" ||
		!/^[A-Za-z0-9._:-]{1,128}$/u.test(bindleName) ||
		typeof verifyPool !== "function" ||
		types.isProxy(verifyPool)
	)
		throw new AlchemyIacError(
			"RIVET_POOL_UNVERIFIED",
			"a verified document application and pool are required",
		);
	const source = bindRivetHttpSource(options.source);
	const pool = Object.freeze({ source, poolDigest, isolationDigest, poolHost });
	const matches = () => {
		try {
			const registry = inspectRivetRegistry(source.registry);
			return (
				isRivetHttpDocumentApplication(application) &&
				source.binding === application.http &&
				source.resourceName === application.http.actorName &&
				source.sourceFence.environmentDigest ===
					application.document.semanticDigest &&
				registry?.names.length === 2 &&
				registry.actor(application.http.actorName) === application.http.actor &&
				registry.actor(application.document.actorName) ===
					application.document.actor
			);
		} catch {
			return false;
		}
	};
	const base = createRivetMultiPoolPrimitiveMappers<
		RivetDocumentHttpEntrypoint,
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
	const documentName = application.document.actorName;
	if (
		application.grant.resourceName !== documentName ||
		application.bindleName !== bindleName
	)
		throw new AlchemyIacError(
			"BINDLE_GRAPH_UNSUPPORTED",
			"the document grant does not match the application",
		);
	const namesEqual = (left: readonly string[], right: readonly string[]) =>
		left.length === right.length &&
		everyBounded(left, (item) => includesBounded(right, item)) &&
		everyBounded(right, (item) => includesBounded(left, item));
	const validateGraph = (graph: AlchemyPrimitiveGraph<Requirements>) => {
		const app = graph.nodes[applicationName];
		const document = graph.nodes[documentName];
		if (
			!matches() ||
			graph.bindleName !== bindleName ||
			application.bindleName !== bindleName ||
			app === undefined ||
			app.declaration.kind !== source.kind ||
			!namesEqual(app.dependencies, [documentName]) ||
			document === undefined ||
			document.declaration.kind !== "data" ||
			document.dependencies.length !== 0 ||
			document.declaration.annotations.length !== 0 ||
			!namesEqual(document.declaration.declaredAllow, application.grant.allow)
		)
			throw new AlchemyIacError(
				"BINDLE_GRAPH_UNSUPPORTED",
				"the document and application graph does not match the verified runtime",
			);
		for (const [name, row] of Object.entries(graph.nodes))
			if (
				(row.declaration.kind === "data" && name !== documentName) ||
				(name !== applicationName &&
					includesBounded(row.dependencies, documentName))
			)
				throw new AlchemyIacError(
					"BINDLE_GRAPH_UNSUPPORTED",
					"the document is bound to another resource",
				);
	};
	const validDocument = (declaration: PrimitiveDeclaration) =>
		declaration.kind === "data" &&
		declaration.name === documentName &&
		declaration.stableId === `data:${documentName}` &&
		declaration.dependsOn.length === 0 &&
		declaration.annotations.length === 0 &&
		namesEqual(declaration.declaredAllow, application.grant.allow);
	const validateDocument = (
		input: AlchemyPrimitiveInput<RivetHttpEntrypoint, Requirements>,
	) => {
		if (
			!matches() ||
			input.bindleName !== bindleName ||
			!validDocument(input.declaration) ||
			input.entrypoint !== undefined ||
			Object.keys(input.dependencyDeclarations).length !== 0
		)
			throw new AlchemyIacError(
				"BINDLE_GRAPH_UNSUPPORTED",
				"the document does not match the verified runtime",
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
				"Only the captured application and its one document dependency are bound in this pool.",
			]),
			validateGraph,
			validate: (
				input: AlchemyPrimitiveInput<RivetHttpEntrypoint, Requirements>,
			) => {
				const dependency = input.dependencyDeclarations[documentName];
				if (
					!matches() ||
					input.bindleName !== bindleName ||
					!namesEqual(input.declaration.dependsOn, ["data"]) ||
					!namesEqual(Object.keys(input.dependencyDeclarations), [
						documentName,
					]) ||
					dependency === undefined ||
					!validDocument(dependency)
				)
					throw new AlchemyIacError(
						"BINDLE_GRAPH_UNSUPPORTED",
						"the application document dependency does not match its runtime",
					);
				base[kind].validate(withoutDependencies(input));
			},
			build: (input: DocumentMapperBuildInput<Requirements>) => {
				const dependency = input.dependencyDeclarations[documentName];
				if (
					!matches() ||
					input.bindleName !== bindleName ||
					!namesEqual(input.declaration.dependsOn, ["data"]) ||
					!namesEqual(Object.keys(input.dependencyDeclarations), [
						documentName,
					]) ||
					dependency === undefined ||
					!validDocument(dependency) ||
					!namesEqual(Object.keys(input.dependencies), [documentName])
				)
					throw new AlchemyIacError(
						"BINDLE_GRAPH_UNSUPPORTED",
						"the application document dependency does not match its runtime",
					);
				base[kind].validate(withoutDependencies(input));
				const primary = input.dependencies[documentName];
				if (primary === undefined)
					throw new AlchemyIacError(
						"BINDLE_GRAPH_UNSUPPORTED",
						"the shared document resource is missing",
					);
				return Effect.succeed({
					primary,
					resources: [],
					sharedDependency: documentName,
					boundDependencies: [documentName],
					boundEntrypoint: application.http.entrypoint,
				});
			},
		});
	const data: AlchemyPrimitiveMapper<
		RivetHttpEntrypoint,
		Requirements,
		Providers
	> = Object.freeze({
		resourceTypes: Object.freeze(["Rivet.DurableObject"]),
		operations: application.grant.allow,
		annotations: Object.freeze([]),
		bindsEntrypoint: false,
		limitations: Object.freeze([
			"The document shares the application's verified pool; host fencing, storage bounds and pricing coverage are required.",
		]),
		validateGraph,
		validate: validateDocument,
		build: (input: DocumentMapperBuildInput<Requirements>) => {
			validateDocument(input);
			if (Object.keys(input.dependencies).length !== 0)
				throw new AlchemyIacError(
					"BINDLE_GRAPH_UNSUPPORTED",
					"the document cannot bind dependencies",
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
		data,
	});
}
