/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-object-parameters, anti-slop/no-reflect-apply, anti-slop/require-safety-comment-for-type-assertion */
import { types } from "node:util";
import {
	AlchemyIacError,
	type AlchemyPrimitiveGraph,
	type AlchemyPrimitiveInput,
	type AlchemyPrimitiveMapper,
	type PrimitiveDeclaration,
} from "@hobo/iac-alchemy";
import { isResource } from "alchemy/Resource";
import type { Stack } from "alchemy/Stack";
import * as Effect from "effect/Effect";
import { isRivetAsyncResult } from "./rivet-synchronous-authority.js";
import {
	createNativeWebSocketMapper,
	disabledReplay,
	type RivetWebSocketMapperOptions,
} from "./rivet-websocket-bindle-mapper.js";
import {
	inspectRivetWebSocketDurableObject,
	own,
} from "./rivet-websocket-durable-object.js";

function list(value: unknown): readonly string[] | undefined {
	if (
		!Array.isArray(value) ||
		types.isProxy(value) ||
		Object.getPrototypeOf(value) !== Array.prototype ||
		value.length > 256 ||
		Reflect.ownKeys(value).length !== value.length + 1
	)
		return undefined;
	const result: string[] = [];
	for (let index = 0; index < value.length; index++) {
		const item = own(value, String(index));
		if (typeof item !== "string" || result.includes(item)) return undefined;
		result.push(item);
	}
	return result;
}
function recordKeys(value: unknown): readonly string[] | undefined {
	if (typeof value !== "object" || value === null || types.isProxy(value))
		return undefined;
	const keys = Reflect.ownKeys(value);
	if (keys.length > 256) return undefined;
	const result: string[] = [];
	for (const key of keys) {
		if (typeof key !== "string") return undefined;
		const field = Object.getOwnPropertyDescriptor(value, key);
		if (!field?.enumerable || !Object.hasOwn(field, "value")) return undefined;
		result.push(key);
	}
	return result;
}
function hasData(value: object, key: string): boolean {
	if (types.isProxy(value)) return false;
	const field = Object.getOwnPropertyDescriptor(value, key);
	return (
		field !== undefined &&
		Object.hasOwn(field, "value") &&
		field.enumerable === true
	);
}

export function createRivetWebSocketKvBindleMappers<
	Entrypoint,
	Requirements,
	Services,
>(
	options: RivetWebSocketMapperOptions<Entrypoint, Requirements, Services>,
): Readonly<
	Record<
		"websocket" | "kv",
		AlchemyPrimitiveMapper<Entrypoint, Requirements, Services | Stack>
	>
> {
	const identity = inspectRivetWebSocketDurableObject(options.object);
	if (identity?.kind !== "websocket-kv" || !identity.kv)
		throw new AlchemyIacError(
			"RIVET_SOURCE_INVALID",
			"a composed native WebSocket and key-value class is required",
		);
	const grant = identity.kv;
	const base = createNativeWebSocketMapper(options, "websocket-kv");
	const resolver = Object.getOwnPropertyDescriptor(
		options.definition,
		"entrypoint",
	);
	if (
		!resolver ||
		!Object.hasOwn(resolver, "value") ||
		typeof resolver.value !== "function" ||
		types.isProxy(resolver.value)
	)
		throw new AlchemyIacError(
			"RIVET_SOURCE_INVALID",
			"the Bindle entrypoint resolver is required",
		);
	const entrypoint = Reflect.apply(resolver.value, options.definition, [
		identity.applicationName,
	]) as Entrypoint | undefined;
	if (isRivetAsyncResult(entrypoint) || entrypoint === undefined)
		throw new AlchemyIacError(
			"RIVET_SOURCE_INVALID",
			"the WebSocket entrypoint is required",
		);
	const appDeclaration: PrimitiveDeclaration = Object.freeze({
		kind: "websocket",
		name: identity.applicationName,
		stableId: `websocket:${identity.applicationName}`,
		declaredAllow: identity.allow,
		dependsOn: Object.freeze([]),
		annotations: Object.freeze([
			{
				provider: "hobo",
				option: "session-replay",
				config: Object.freeze({ enabled: false }),
			},
		]),
	});
	const same = (left: unknown, right: readonly string[]) => {
		const captured = list(left);
		return (
			captured !== undefined &&
			captured.length === right.length &&
			captured.every((item) => right.includes(item))
		);
	};
	const validKv = (value: unknown) =>
		own(value, "kind") === "kv" &&
		own(value, "name") === grant.resourceName &&
		own(value, "stableId") === `kv:${grant.resourceName}` &&
		same(own(value, "dependsOn"), []) &&
		same(own(value, "annotations"), []) &&
		same(own(value, "declaredAllow"), grant.allow);
	const invalid = (): never => {
		throw new AlchemyIacError(
			"BINDLE_GRAPH_UNSUPPORTED",
			"the WebSocket and key-value graph differs from the captured native class",
		);
	};
	const appInput = (
		input: AlchemyPrimitiveInput<Entrypoint, Requirements>,
	) => ({
		bindleName: input.bindleName,
		requirements: input.requirements,
		declaration: appDeclaration,
		entrypoint,
		dependencyDeclarations: Object.freeze({}),
	});
	const validateGraph = (graph: AlchemyPrimitiveGraph<Requirements>) => {
		const app = graph.nodes[identity.applicationName];
		const store = graph.nodes[grant.resourceName];
		if (
			graph.bindleName !== identity.bindleName ||
			!app ||
			!store ||
			!same(app.dependencies, [grant.resourceName]) ||
			store.dependencies.length !== 0 ||
			!validKv(store.declaration)
		)
			return invalid();
		for (const [name, row] of Object.entries(graph.nodes))
			if (
				name !== identity.applicationName &&
				row.dependencies.includes(grant.resourceName)
			)
				return invalid();
	};
	const validateKv = (
		input: AlchemyPrimitiveInput<Entrypoint, Requirements>,
	) => {
		const declarations = own(input, "dependencyDeclarations");
		if (
			own(input, "bindleName") !== identity.bindleName ||
			!validKv(own(input, "declaration")) ||
			own(input, "entrypoint") !== undefined ||
			!same(recordKeys(declarations), []) ||
			!hasData(input, "requirements")
		)
			return invalid();
		base.validate?.(appInput(input));
	};
	const validateApp = (
		input: AlchemyPrimitiveInput<Entrypoint, Requirements>,
	) => {
		const declaration = own(input, "declaration");
		const declarations = own(input, "dependencyDeclarations");
		const dependency = own(declarations, grant.resourceName);
		if (
			own(input, "bindleName") !== identity.bindleName ||
			own(input, "entrypoint") !== entrypoint ||
			own(declaration, "kind") !== "websocket" ||
			own(declaration, "name") !== identity.applicationName ||
			own(declaration, "stableId") !==
				`websocket:${identity.applicationName}` ||
			!same(own(declaration, "declaredAllow"), identity.allow) ||
			!disabledReplay(own(declaration, "annotations")) ||
			!same(own(declaration, "dependsOn"), ["kv"]) ||
			!same(recordKeys(declarations), [grant.resourceName]) ||
			!dependency ||
			!validKv(dependency) ||
			!hasData(input, "requirements")
		)
			return invalid();
		base.validate?.(appInput(input));
	};
	type BuildInput = Parameters<
		AlchemyPrimitiveMapper<Entrypoint, Requirements, Services | Stack>["build"]
	>[0];
	const kv: AlchemyPrimitiveMapper<Entrypoint, Requirements, Services | Stack> =
		Object.freeze({
			resourceTypes: base.resourceTypes,
			operations: grant.allow,
			annotations: Object.freeze([]),
			bindsEntrypoint: false,
			limitations: Object.freeze([
				"Storage shares the WebSocket class and pool; its scoped operations require pricing coverage.",
			]),
			validateGraph,
			validate: validateKv,
			build: (input: BuildInput) => {
				validateKv(input);
				if (!same(recordKeys(own(input, "dependencies")), [])) return invalid();
				return base
					.build({
						...appInput(input),
						dependencies: {},
						bindingDependencies: {},
					})
					.pipe(
						Effect.map((result) => {
							if (!result.primary) return invalid();
							return {
								primary: result.primary,
								resources: result.resources,
								boundDependencies: [],
							};
						}),
					);
			},
		});
	const websocket: AlchemyPrimitiveMapper<
		Entrypoint,
		Requirements,
		Services | Stack
	> = Object.freeze({
		resourceTypes: base.resourceTypes,
		operations: base.operations,
		annotations: base.annotations,
		bindsEntrypoint: true,
		limitations: Object.freeze([
			"Replay is unsupported; one scoped key-value port shares the class and pool.",
			...(base.limitations ?? []),
		]),
		validateGraph,
		validate: validateApp,
		build: (input: BuildInput) => {
			validateApp(input);
			const dependencies = own(input, "dependencies");
			if (!same(recordKeys(dependencies), [grant.resourceName]))
				return invalid();
			const primary = own(dependencies, grant.resourceName);
			if (!isResource(primary)) return invalid();
			return Effect.sync(() => {
				validateApp(input);
				return {
					primary,
					resources: [],
					sharedDependency: grant.resourceName,
					boundDependencies: [grant.resourceName],
					boundEntrypoint: entrypoint,
				};
			});
		},
	});
	return Object.freeze({ websocket, kv });
}
