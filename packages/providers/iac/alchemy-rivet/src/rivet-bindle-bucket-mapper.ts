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
	inspectRivetBindleBucketApplication,
	type RivetBindleBucketApplication,
} from "./rivet-bindle-bucket.js";
import { everyBounded, includesBounded } from "./rivet-bounded-array.js";
import {
	createRivetHttpKvMappers,
	type RivetHttpKvMapperOptions,
} from "./rivet-http-kv.js";
import type { RivetHttpEntrypoint } from "./rivet-runtime.js";

export interface RivetBindleBucketMapperOptions
	extends Omit<RivetHttpKvMapperOptions, "application"> {
	readonly application: RivetBindleBucketApplication;
}
function invalid(): never {
	throw new AlchemyIacError(
		"BINDLE_GRAPH_UNSUPPORTED",
		"the bucket graph does not match the verified application",
	);
}
function boundedNames(value: readonly string[]): boolean {
	if (
		!Array.isArray(value) ||
		types.isProxy(value) ||
		Object.getPrototypeOf(value) !== Array.prototype ||
		value.length > 256 ||
		Reflect.ownKeys(value).length !== value.length + 1
	)
		return false;
	for (let i = 0; i < value.length; i++) {
		const field = Object.getOwnPropertyDescriptor(value, String(i));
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
	return (
		boundedNames(left) &&
		boundedNames(right) &&
		left.length === right.length &&
		everyBounded(left, (value) => includesBounded(right, value)) &&
		everyBounded(right, (value) => includesBounded(left, value))
	);
}
export function createRivetBindleBucketMappers<Requirements>(
	options: RivetBindleBucketMapperOptions,
): Readonly<
	Record<
		"api" | "web" | "service" | "ui" | "bucket",
		AlchemyPrimitiveMapper<RivetHttpEntrypoint, Requirements, Providers>
	>
> {
	if (typeof options !== "object" || options === null || types.isProxy(options))
		return invalid();
	const fields = [
		"application",
		"source",
		"poolDigest",
		"isolationDigest",
		"poolHost",
		"verifyPool",
	];
	if (Reflect.ownKeys(options).length !== fields.length) return invalid();
	for (let i = 0; i < fields.length; i++) {
		const key = fields[i];
		if (!key) return invalid();
		const field = Object.getOwnPropertyDescriptor(options, key);
		if (field?.enumerable !== true || !Object.hasOwn(field, "value"))
			return invalid();
	}
	const source = bindRivetHttpSource(options.source);
	const captured = inspectRivetBindleBucketApplication(options.application);
	if (!captured || source.resourceName !== captured.applicationName)
		return invalid();
	const base = createRivetHttpKvMappers<Requirements>({
		...options,
		source,
		application: captured.application,
	});
	const resourceName = captured.grant.resourceName;
	const validBucket = (declaration: PrimitiveDeclaration) =>
		declaration.kind === "bucket" &&
		declaration.name === resourceName &&
		declaration.stableId === `bucket:${resourceName}` &&
		declaration.dependsOn.length === 0 &&
		declaration.annotations.length === 0 &&
		same(declaration.declaredAllow, captured.grant.allow);
	const validateGraph = (graph: AlchemyPrimitiveGraph<Requirements>) => {
		const app = graph.nodes[captured.applicationName];
		const bucket = graph.nodes[resourceName];
		if (
			graph.bindleName !== captured.bindleName ||
			!app ||
			app.declaration.kind !== source.kind ||
			!same(app.dependencies, [resourceName]) ||
			!bucket ||
			bucket.dependencies.length !== 0 ||
			!validBucket(bucket.declaration)
		)
			return invalid();
		const rows = Object.entries(graph.nodes);
		for (let i = 0; i < rows.length; i++) {
			const row = rows[i];
			if (
				!row ||
				(row[1].declaration.kind === "bucket" && row[0] !== resourceName) ||
				(row[0] !== captured.applicationName &&
					includesBounded(row[1].dependencies, resourceName))
			)
				return invalid();
		}
	};
	const validateBucket = (
		input: AlchemyPrimitiveInput<RivetHttpEntrypoint, Requirements>,
	) => {
		if (
			input.bindleName !== captured.bindleName ||
			!validBucket(input.declaration) ||
			input.entrypoint !== undefined ||
			Object.keys(input.dependencyDeclarations).length !== 0
		)
			return invalid();
		base[source.kind].validate(appInput(input));
	};
	const appInput = (
		input: AlchemyPrimitiveInput<RivetHttpEntrypoint, Requirements>,
	) => {
		const kind = source.kind;
		const declaration: PrimitiveDeclaration = {
			kind,
			name: captured.applicationName,
			stableId: `${kind}:${captured.applicationName}`,
			declaredAllow: [],
			dependsOn: [],
			annotations: [],
		};
		return {
			bindleName: input.bindleName,
			requirements: input.requirements,
			declaration,
			entrypoint: captured.application.http.entrypoint,
			dependencyDeclarations: {},
		};
	};
	const withoutDependencies = (
		input: AlchemyPrimitiveInput<RivetHttpEntrypoint, Requirements>,
	) => {
		const dependency = input.dependencyDeclarations[resourceName];
		if (
			input.bindleName !== captured.bindleName ||
			input.entrypoint !== captured.application.http.entrypoint ||
			!same(input.declaration.dependsOn, ["bucket"]) ||
			!same(Object.keys(input.dependencyDeclarations), [resourceName]) ||
			!dependency ||
			!validBucket(dependency)
		)
			return invalid();
		return {
			...input,
			declaration: { ...input.declaration, dependsOn: [] },
			dependencyDeclarations: Object.freeze({}),
		};
	};
	type BuildInput = Parameters<
		AlchemyPrimitiveMapper<
			RivetHttpEntrypoint,
			Requirements,
			Providers
		>["build"]
	>[0];
	const app = (
		kind: "api" | "web" | "service" | "ui",
	): AlchemyPrimitiveMapper<RivetHttpEntrypoint, Requirements, Providers> =>
		Object.freeze({
			resourceTypes: base[kind].resourceTypes,
			operations: base[kind].operations,
			annotations: base[kind].annotations,
			bindsEntrypoint: true,
			limitations: Object.freeze([
				"Only the captured application and its one asynchronous bucket dependency share this verified pool.",
				"Blob events, presigned URLs, streaming and the synchronous WASI blobstore are not implemented.",
			]),
			validateGraph,
			validate: (
				input: AlchemyPrimitiveInput<RivetHttpEntrypoint, Requirements>,
			) => {
				base[kind].validate(withoutDependencies(input));
			},
			build: (input: BuildInput) => {
				base[kind].validate(withoutDependencies(input));
				if (!same(Object.keys(input.dependencies), [resourceName]))
					return invalid();
				const primary = input.dependencies[resourceName];
				if (!primary) return invalid();
				return Effect.succeed({
					primary,
					resources: [],
					sharedDependency: resourceName,
					boundDependencies: [resourceName],
					boundEntrypoint: captured.application.http.entrypoint,
				});
			},
		});
	const bucket: AlchemyPrimitiveMapper<
		RivetHttpEntrypoint,
		Requirements,
		Providers
	> = Object.freeze({
		resourceTypes: Object.freeze(["Rivet.DurableObject"]),
		operations: captured.grant.allow,
		annotations: Object.freeze([]),
		bindsEntrypoint: false,
		limitations: Object.freeze([
			"Bucket objects share the application's verified DurableObject pool; host namespace isolation, storage bounds and pricing coverage are required.",
			"Object bodies are limited to 20,480 bytes; names and content types are limited to 512 bytes.",
			"Blob events, presigned URLs, streaming and the synchronous WASI blobstore are not implemented; reconcile unknown mutations before retrying.",
		]),
		validateGraph,
		validate: validateBucket,
		build: (input: BuildInput) => {
			validateBucket(input);
			if (Object.keys(input.dependencies).length !== 0) return invalid();
			return base[source.kind]
				.build({
					...appInput(input),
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
		api: app("api"),
		web: app("web"),
		service: app("service"),
		ui: app("ui"),
		bucket,
	});
}
/* oxlint-enable anti-slop/no-runtime-typeof */
