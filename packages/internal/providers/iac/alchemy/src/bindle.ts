import { types } from "node:util";
import { observeUnexpectedSynchronousResult } from "@hobo/iac-alchemy-contracts/synchronous-result";
import { isResource, type ResourceLike } from "alchemy/Resource";
import { StackContext } from "alchemy/StackContext";
import * as Effect from "effect/Effect";
import * as Option from "effect/Option";
import {
	type AlchemyBindingPrimitive,
	type AlchemyBindingValue,
	type AlchemyBindleMapping,
	type AlchemyBindleOptions,
	type AlchemyPrimitiveGraph,
	type AlchemyPrimitiveMapper,
	type BindleForAlchemy,
	type PrimitiveDeclaration,
	snapshotData,
	supportCallable,
	supportNames,
	validName,
} from "./bindle-contract.js";
import { AlchemyIacError } from "./errors.js";

const applyEntrypoint = Reflect.apply;
const hasOwnDescriptor = Object.hasOwn;
const isProxy = types.isProxy;

interface OrderedPrimitive<Entrypoint, Requirements, Services> {
	declaration: PrimitiveDeclaration;
	entrypoint: Entrypoint | undefined;
	dependencies: string[];
	mapper: AlchemyPrimitiveMapper<Entrypoint, Requirements, Services>;
}

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type -- SAFETY: declarations are checked before their fields are read. */
function dataRecord(value: unknown): value is Record<string, unknown> {
	return (
		typeof value === "object" &&
		value !== null &&
		!isProxy(value) &&
		!Array.isArray(value)
	);
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */

type MapperServices<Mapper> = Mapper extends {
	readonly build: (
		...args: never[]
	) => Effect.Effect<infer _Output, never, infer Services>;
}
	? Services
	: never;

export function mapBindleToAlchemy<
	Entrypoint,
	Requirements,
	const Mappers extends Readonly<
		Record<
			string,
			{
				readonly build: (
					...args: never[]
				) => Effect.Effect<unknown, never, unknown>;
			}
		>
	>,
>(
	bindle: BindleForAlchemy<Entrypoint, Requirements>,
	mappers: Mappers &
		Readonly<
			Record<string, AlchemyPrimitiveMapper<Entrypoint, Requirements, unknown>>
		>,
	options: AlchemyBindleOptions<Requirements>,
): Effect.Effect<
	AlchemyBindleMapping,
	never,
	MapperServices<Mappers[keyof Mappers]>
> {
	type Services = MapperServices<Mappers[keyof Mappers]>;
	/* oxlint-disable anti-slop/no-runtime-typeof -- SAFETY: Bindle objects and callbacks cross an external boundary and must be validated before reflection or invocation. */
	if (
		isProxy(bindle) ||
		typeof bindle !== "object" ||
		bindle === null ||
		Array.isArray(bindle)
	)
		throw new AlchemyIacError(
			"BINDLE_INVALID",
			"a bindle data record is required",
		);
	const data = <Key extends keyof BindleForAlchemy<Entrypoint, Requirements>>(
		key: Key,
	): BindleForAlchemy<Entrypoint, Requirements>[Key] => {
		const property = Object.getOwnPropertyDescriptor(bindle, key);
		if (property === undefined || !hasOwnDescriptor(property, "value"))
			throw new AlchemyIacError(
				"BINDLE_INVALID",
				"bindle fields must be own data",
			);
		// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- SAFETY: this is the unchanged own-data value of the typed Bindle input.
		return property.value as BindleForAlchemy<Entrypoint, Requirements>[Key];
	};
	const bindleName = data("name");
	if (typeof bindleName !== "string" || !validName(bindleName))
		throw new AlchemyIacError("BINDLE_INVALID", "bindle name is invalid");
	const entrypointOf = data("entrypoint");
	if (typeof entrypointOf !== "function" || isProxy(entrypointOf))
		throw new AlchemyIacError("BINDLE_INVALID", "bindle entrypoint is invalid");
	/* oxlint-enable anti-slop/no-runtime-typeof */
	const requirements = snapshotData(data("requirements"));
	const resourceDeclarations = snapshotData(data("resources"));
	const edges = snapshotData(data("edges"));
	const connectorProperty = Object.getOwnPropertyDescriptor(
		bindle,
		"connectors",
	);
	if (
		connectorProperty !== undefined &&
		!hasOwnDescriptor(connectorProperty, "value")
	)
		throw new AlchemyIacError(
			"BINDLE_INVALID",
			"bindle connectors must be own data",
		);
	const connectorData = connectorProperty?.value;
	const connectors =
		connectorData === undefined ? undefined : snapshotData(connectorData);
	if (
		!dataRecord(resourceDeclarations) ||
		!Array.isArray(edges) ||
		(connectors !== undefined && !dataRecord(connectors))
	)
		throw new AlchemyIacError(
			"BINDLE_INVALID",
			"bindle containers must be bounded data",
		);
	const entries = Object.entries(resourceDeclarations);
	if (entries.length === 0 || entries.length > 256 || edges.length > 1024)
		throw new AlchemyIacError(
			"BINDLE_INVALID",
			"a bounded resource graph is required",
		);
	for (const [name, declaration] of entries) {
		if (
			!dataRecord(declaration) ||
			!validName(name) ||
			!validName(declaration.kind) ||
			declaration.name !== name ||
			declaration.stableId !== `${declaration.kind}:${name}` ||
			!Array.isArray(declaration.declaredAllow) ||
			!Array.isArray(declaration.dependsOn) ||
			!Array.isArray(declaration.annotations) ||
			declaration.declaredAllow.length > 256 ||
			declaration.dependsOn.length > 256 ||
			declaration.annotations.length > 256 ||
			declaration.declaredAllow.some((verb) => !validName(verb)) ||
			declaration.dependsOn.some((dependency) => !validName(dependency)) ||
			declaration.annotations.some(
				(annotation) =>
					!dataRecord(annotation) ||
					!validName(annotation.provider) ||
					!validName(annotation.option) ||
					!dataRecord(annotation.config),
			)
		)
			throw new AlchemyIacError(
				"BINDLE_INVALID",
				`invalid identity for resource ${name}`,
			);
	}
	for (const edge of edges)
		if (!dataRecord(edge) || !validName(edge.from) || !validName(edge.to))
			throw new AlchemyIacError(
				"BINDLE_INVALID",
				"bindle edges must be valid data",
			);
	let unsupportedReason: string | undefined;
	try {
		const decision = options.assessRequirements(requirements);
		observeUnexpectedSynchronousResult(decision);
		if (isProxy(decision)) throw new Error("invalid requirement decision");
		const status = Object.getOwnPropertyDescriptor(decision, "status");
		if (status === undefined || !hasOwnDescriptor(status, "value"))
			throw new Error("invalid requirement decision");
		if (status.value === "unsupported") {
			const reason = Object.getOwnPropertyDescriptor(decision, "reason");
			/* oxlint-disable anti-slop/no-runtime-typeof -- SAFETY: the provider callback can return malformed data across the adapter boundary. */
			if (
				reason === undefined ||
				!hasOwnDescriptor(reason, "value") ||
				typeof reason.value !== "string" ||
				!validName(reason.value)
			)
				throw new Error("invalid requirement decision");
			/* oxlint-enable anti-slop/no-runtime-typeof */
			unsupportedReason = reason.value;
		} else if (status.value !== "supported") {
			throw new Error("invalid requirement decision");
		}
	} catch {
		throw new AlchemyIacError(
			"REQUIREMENTS_ASSESSMENT_FAILED",
			"provider could not assess bindle requirements",
		);
	}
	if (unsupportedReason !== undefined)
		throw new AlchemyIacError(
			"BINDLE_REQUIREMENTS_UNSUPPORTED",
			unsupportedReason,
		);
	if (connectors !== undefined && Object.keys(connectors).length > 0)
		throw new AlchemyIacError(
			"BINDLE_CONNECTORS_UNSUPPORTED",
			"connector authorization and runtime bindings are not mapped",
		);
	if (
		!validName(bindleName) ||
		entries.length === 0 ||
		entries.length > 256 ||
		edges.length > 1024
	)
		throw new AlchemyIacError(
			"BINDLE_INVALID",
			"a bounded named bindle and resource graph are required",
		);
	const rows = new Map<
		string,
		OrderedPrimitive<Entrypoint, Requirements, Services>
	>();
	for (const [name, declaration] of entries) {
		if (
			!dataRecord(declaration) ||
			!validName(name) ||
			!validName(declaration.kind) ||
			name !== declaration.name ||
			declaration.stableId !== `${declaration.kind}:${name}` ||
			!Array.isArray(declaration.declaredAllow) ||
			!Array.isArray(declaration.dependsOn) ||
			!Array.isArray(declaration.annotations) ||
			declaration.declaredAllow.length > 256 ||
			declaration.dependsOn.length > 256 ||
			declaration.annotations.length > 256 ||
			declaration.declaredAllow.some((verb) => !validName(verb)) ||
			declaration.dependsOn.some((dependency) => !validName(dependency)) ||
			declaration.annotations.some(
				(annotation) =>
					!dataRecord(annotation) ||
					!validName(annotation.provider) ||
					!validName(annotation.option) ||
					!dataRecord(annotation.config),
			) ||
			new Set(declaration.declaredAllow).size !==
				declaration.declaredAllow.length
		)
			throw new AlchemyIacError(
				"BINDLE_INVALID",
				`invalid identity for resource ${name}`,
			);
		const candidate = Object.hasOwn(mappers, declaration.kind)
			? mappers[declaration.kind]
			: undefined;
		if (candidate === undefined)
			throw new AlchemyIacError(
				"PRIMITIVE_UNSUPPORTED",
				`no Alchemy mapping for ${declaration.kind}`,
			);
		type MutableMapper = {
			-readonly [Key in keyof AlchemyPrimitiveMapper<
				Entrypoint,
				Requirements,
				Services
			>]: AlchemyPrimitiveMapper<Entrypoint, Requirements, Services>[Key];
		};
		/* oxlint-disable anti-slop/require-safety-comment-for-type-assertion */
		const mapper: MutableMapper = {
			resourceTypes: Object.freeze([...candidate.resourceTypes]),
			operations: Object.freeze([...candidate.operations]),
			annotations: Object.freeze([...candidate.annotations]),
			bindsEntrypoint: candidate.bindsEntrypoint,
			build: candidate.build as MutableMapper["build"],
		};
		/* oxlint-enable anti-slop/require-safety-comment-for-type-assertion */
		if (candidate.bindingTypes !== undefined)
			mapper.bindingTypes = Object.freeze([...candidate.bindingTypes]);
		if (candidate.limitations !== undefined)
			mapper.limitations = Object.freeze([...candidate.limitations]);
		if (candidate.validate !== undefined) mapper.validate = candidate.validate;
		if (candidate.validateGraph !== undefined)
			mapper.validateGraph = candidate.validateGraph;
		const precedenceField = Object.getOwnPropertyDescriptor(
			candidate,
			"buildAfter",
		);
		if (
			(precedenceField === undefined && "buildAfter" in candidate) ||
			(precedenceField !== undefined &&
				(!hasOwnDescriptor(precedenceField, "value") ||
					!supportCallable(precedenceField.value)))
		)
			throw new AlchemyIacError(
				"BINDLE_VALIDATION_UNAVAILABLE",
				`build precedence for ${name} is unavailable`,
			);
		if (precedenceField) mapper.buildAfter = precedenceField.value;
		Object.freeze(mapper);
		if (
			(mapper.resourceTypes.length === 0 &&
				(mapper.bindingTypes?.length ?? 0) === 0) ||
			mapper.resourceTypes.length > 256 ||
			(mapper.bindingTypes?.length ?? 0) > 256 ||
			(mapper.bindingTypes?.some((type) => !validName(type)) ?? false) ||
			mapper.operations.length > 256 ||
			mapper.annotations.length > 256 ||
			(mapper.limitations !== undefined &&
				(mapper.limitations.length > 256 ||
					mapper.limitations.some((limitation) => !validName(limitation)))) ||
			mapper.resourceTypes.some((type) => !validName(type))
		)
			throw new AlchemyIacError(
				"PRIMITIVE_UNSUPPORTED",
				`mapping for ${name} has invalid or missing capability metadata`,
			);
		const unsupportedOperation = declaration.declaredAllow.find(
			(verb) => !mapper.operations.includes(verb),
		);
		const unsupportedAnnotation = declaration.annotations.find(
			(annotation) =>
				!mapper.annotations.includes(
					`${annotation.provider}:${annotation.option}`,
				),
		);
		if (
			unsupportedOperation !== undefined ||
			unsupportedAnnotation !== undefined
		) {
			const missing =
				unsupportedOperation !== undefined
					? `operation ${unsupportedOperation}`
					: `annotation ${unsupportedAnnotation?.provider}:${unsupportedAnnotation?.option}`;
			const detail = mapper.limitations?.[0];
			throw new AlchemyIacError(
				"PRIMITIVE_UNSUPPORTED",
				`mapping for ${name} does not support ${missing}${detail === undefined ? "" : `: ${detail}`}`,
			);
		}
		// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- SAFETY: the own-data resolver has the typed Bindle entrypoint contract.
		const entrypoint = applyEntrypoint(entrypointOf, bindle, [name]) as
			| Entrypoint
			| undefined;
		if (entrypoint !== undefined && !mapper.bindsEntrypoint)
			throw new AlchemyIacError(
				"ENTRYPOINT_UNSUPPORTED",
				`mapping for ${name} cannot bind application logic`,
			);
		rows.set(name, { declaration, entrypoint, dependencies: [], mapper });
	}
	const seen = new Set<string>();
	for (const edge of edges) {
		if (!dataRecord(edge) || !validName(edge.from) || !validName(edge.to))
			throw new AlchemyIacError(
				"BINDLE_GRAPH_UNSUPPORTED",
				"dependency edge is invalid",
			);
		const row = rows.get(edge.from);
		const key = JSON.stringify([edge.from, edge.to]);
		if (
			row === undefined ||
			!rows.has(edge.to) ||
			edge.from === edge.to ||
			seen.has(key)
		)
			throw new AlchemyIacError(
				"BINDLE_GRAPH_UNSUPPORTED",
				"dependency edges must be unique and refer to declared resources",
			);
		seen.add(key);
		row.dependencies.push(edge.to);
	}
	for (const row of rows.values()) {
		const declaredKinds = [...row.declaration.dependsOn].sort();
		const mappedKinds = row.dependencies
			.map((dependency) => rows.get(dependency)?.declaration.kind)
			.sort();
		if (
			declaredKinds.length !== mappedKinds.length ||
			declaredKinds.some((kind, index) => kind !== mappedKinds[index])
		)
			throw new AlchemyIacError(
				"BINDLE_GRAPH_UNSUPPORTED",
				`resource ${row.declaration.name} has an unrepresented dependency`,
			);
	}
	const graphNodes: Record<
		string,
		AlchemyPrimitiveGraph<Requirements>["nodes"][string]
	> = Object.create(null);
	for (const [name, row] of rows)
		graphNodes[name] = Object.freeze({
			declaration: row.declaration,
			dependencies: Object.freeze([...row.dependencies]),
		});
	const graph = Object.freeze({
		bindleName,
		requirements,
		nodes: Object.freeze(graphNodes),
	});
	const precedence = new Map<string, readonly string[]>();
	let extraEdges = 0;
	for (const [name, row] of rows) {
		let result: unknown;
		try {
			result =
				row.mapper.buildAfter === undefined
					? []
					: row.mapper.buildAfter(graph, row.declaration);
		} catch {
			throw new AlchemyIacError(
				"BINDLE_VALIDATION_UNAVAILABLE",
				`build precedence for ${name} failed`,
			);
		}
		const after = supportNames(result, true);
		if (
			after === undefined ||
			after.some((prior) => prior === name || !rows.has(prior)) ||
			extraEdges + after.length > 1024
		) {
			observeUnexpectedSynchronousResult(result);
			throw new AlchemyIacError(
				"BINDLE_GRAPH_UNSUPPORTED",
				`invalid build precedence for ${name}`,
			);
		}
		extraEdges += after.length;
		precedence.set(name, after);
	}
	const pending = new Set(rows.keys());
	const order: OrderedPrimitive<Entrypoint, Requirements, Services>[] = [];
	while (pending.size > 0) {
		const ready = [...pending]
			.sort()
			.filter(
				(name) =>
					rows.get(name)?.dependencies.every((dep) => !pending.has(dep)) &&
					precedence.get(name)?.every((dep) => !pending.has(dep)),
			);
		if (ready.length === 0)
			throw new AlchemyIacError(
				"BINDLE_GRAPH_UNSUPPORTED",
				"dependency graph contains a cycle",
			);
		for (const name of ready) {
			const row = rows.get(name);
			if (row === undefined)
				throw new AlchemyIacError(
					"BINDLE_INVALID",
					"resource vanished during mapping",
				);
			order.push(row);
			pending.delete(name);
		}
	}
	for (const row of order) {
		const graphValidation: unknown = row.mapper.validateGraph?.(graph);
		if (graphValidation !== undefined) {
			observeUnexpectedSynchronousResult(graphValidation);
			throw new AlchemyIacError(
				"BINDLE_VALIDATION_UNAVAILABLE",
				"graph validation must complete synchronously without a return value",
			);
		}
		const dependencyDeclarations: Record<string, PrimitiveDeclaration> =
			Object.create(null);
		for (const name of row.dependencies) {
			const dependency = rows.get(name);
			if (dependency === undefined)
				throw new AlchemyIacError(
					"BINDLE_GRAPH_UNSUPPORTED",
					"dependency declaration vanished",
				);
			dependencyDeclarations[name] = dependency.declaration;
		}
		const validation: unknown = row.mapper.validate?.({
			bindleName,
			declaration: row.declaration,
			requirements,
			entrypoint: row.entrypoint,
			dependencyDeclarations: Object.freeze(dependencyDeclarations),
		});
		if (validation !== undefined) {
			observeUnexpectedSynchronousResult(validation);
			throw new AlchemyIacError(
				"BINDLE_VALIDATION_UNAVAILABLE",
				"primitive validation must complete synchronously without a return value",
			);
		}
	}
	return Effect.gen(function* () {
		const currentStack = yield* Effect.serviceOption(StackContext);
		if (Option.isNone(currentStack))
			throw new AlchemyIacError(
				"BINDLE_CONTEXT_REQUIRED",
				"bindle mappings require an Alchemy stack context",
			);
		const stack = currentStack.value;
		const ownedResources = new Set<string>();
		const ownedActions = new Set<string>();
		let resourceWrites = 0;
		let actionWrites = 0;
		/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-reflect-get, anti-slop/no-reflect-set -- SAFETY: Alchemy registers stack objects through these dictionaries; the proxy refuses entries owned outside this Bindle. */
		const guardRegistry = <T extends object>(
			registry: Record<string, T>,
			owned: Set<string>,
			kind: "resource" | "action",
		) => {
			const markWrite = () => {
				if (kind === "resource") resourceWrites++;
				else actionWrites++;
			};
			const claim = (target: Record<string, T>, key: string) => {
				if (Object.hasOwn(target, key) && !owned.has(key))
					throw new AlchemyIacError(
						"BINDLE_IDENTITY_COLLISION",
						`Alchemy ${kind} ${key} is already owned outside this Bindle`,
					);
				owned.add(key);
			};
			return new Proxy(registry, {
				get(target, key, receiver) {
					if (typeof key === "string") {
						if (Object.hasOwn(target, key) && !owned.has(key))
							throw new AlchemyIacError(
								"BINDLE_IDENTITY_COLLISION",
								`Alchemy ${kind} ${key} is already owned outside this Bindle`,
							);
						if (!Object.hasOwn(target, key) && key in Object.prototype)
							return undefined;
					}
					return Reflect.get(target, key, receiver);
				},
				set(target, key, value) {
					markWrite();
					if (typeof key === "string") {
						claim(target, key);
						if (!Object.hasOwn(target, key)) {
							Object.defineProperty(target, key, {
								value,
								enumerable: true,
								configurable: true,
								writable: true,
							});
							return true;
						}
					}
					return Reflect.set(target, key, value);
				},
				defineProperty(target, key, descriptor) {
					markWrite();
					if (typeof key === "string") claim(target, key);
					return Reflect.defineProperty(target, key, descriptor);
				},
				deleteProperty(target, key) {
					markWrite();
					if (
						typeof key === "string" &&
						Object.hasOwn(target, key) &&
						!owned.has(key)
					)
						throw new AlchemyIacError(
							"BINDLE_IDENTITY_COLLISION",
							`Alchemy ${kind} ${key} is already owned outside this Bindle`,
						);
					return Reflect.deleteProperty(target, key);
				},
			});
		};
		/* oxlint-enable anti-slop/no-runtime-typeof, anti-slop/no-reflect-get, anti-slop/no-reflect-set */
		const guardedStack = {
			...stack,
			resources: guardRegistry(stack.resources, ownedResources, "resource"),
			actions: guardRegistry(stack.actions, ownedActions, "action"),
		};
		const primary: Record<string, ResourceLike> = Object.create(null);
		const bindings: Record<
			string,
			AlchemyBindingPrimitive<Services>
		> = Object.create(null);
		const attachedBindings = new Set<string>();
		const groups: Record<string, readonly ResourceLike[]> = Object.create(null);
		const resources: ResourceLike[] = [];
		const fqns = new Set<string>();
		const stillRegistered = (resource: ResourceLike) => {
			const descriptor = Object.getOwnPropertyDescriptor(
				stack.resources,
				resource.FQN,
			);
			return (
				descriptor !== undefined &&
				Object.hasOwn(descriptor, "value") &&
				descriptor.value === resource
			);
		};
		for (const row of order) {
			ownedActions.clear();
			const previousResources = new Set(ownedResources);
			const stackResources = new Map(Object.entries(stack.resources));
			const stackActions = new Map(Object.entries(stack.actions));
			const previousResourceWrites = resourceWrites;
			const previousActionWrites = actionWrites;
			const previousBindings = new Map(
				Object.entries(stack.bindings).map(([key, value]) => [key, [...value]]),
			);
			const bindingsUnchanged = () => {
				const entries = Object.entries(stack.bindings);
				return (
					entries.length === previousBindings.size &&
					entries.every(([key, value]) => {
						const previous = previousBindings.get(key);
						return (
							previous !== undefined &&
							previous.length === value.length &&
							previous.every((item, index) => item === value[index])
						);
					})
				);
			};
			const dependencies: Record<string, ResourceLike> = Object.create(null);
			const bindingDependencies: Record<string, AlchemyBindingValue> =
				Object.create(null);
			const priorDeclarations: Record<string, PrimitiveDeclaration> =
				Object.create(null);
			for (const name of Object.keys(primary)) {
				const previous = rows.get(name);
				if (previous === undefined)
					throw new AlchemyIacError(
						"BINDLE_INVALID",
						"prior declaration vanished",
					);
				priorDeclarations[name] = previous.declaration;
			}
			const dependencyDeclarations: Record<string, PrimitiveDeclaration> =
				Object.create(null);
			const dependencyResources: Record<string, readonly ResourceLike[]> =
				Object.create(null);
			for (const name of row.dependencies) {
				const resource = primary[name];
				const binding = bindings[name];
				const dependency = rows.get(name);
				if (
					dependency === undefined ||
					(resource === undefined && binding === undefined)
				)
					throw new AlchemyIacError(
						"BINDLE_GRAPH_UNSUPPORTED",
						"dependency has no Alchemy mapping",
					);
				if (binding !== undefined)
					bindingDependencies[name] = Object.freeze({
						type: binding.type,
						bindingId: binding.bindingId,
						descriptor: binding.descriptor,
					});
				else if (resource !== undefined && groups[name] !== undefined) {
					dependencies[name] = resource;
					dependencyResources[name] = groups[name];
				} else
					throw new AlchemyIacError(
						"BINDLE_GRAPH_UNSUPPORTED",
						"dependency resource group is unavailable",
					);
				dependencyDeclarations[name] = dependency.declaration;
			}
			const mapped = yield* row.mapper
				.build({
					bindleName,
					declaration: row.declaration,
					requirements,
					entrypoint: row.entrypoint,
					dependencies: Object.freeze(dependencies),
					bindingDependencies: Object.freeze(bindingDependencies),
					dependencyResources: Object.freeze(dependencyResources),
					priorPrimitives: Object.freeze(
						Object.assign(Object.create(null), primary),
					),
					priorDeclarations: Object.freeze(priorDeclarations),
					graph,
					dependencyDeclarations: Object.freeze(dependencyDeclarations),
				})
				.pipe(Effect.provideService(StackContext, guardedStack));
			if (
				[...stackResources].some(
					([name, value]) => stack.resources[name] !== value,
				) ||
				[...stackActions].some(
					([name, value]) => stack.actions[name] !== value,
				) ||
				Object.keys(stack.resources).some(
					(name) => !stackResources.has(name) && !ownedResources.has(name),
				) ||
				Object.keys(stack.actions).some(
					(name) => !stackActions.has(name) && !ownedActions.has(name),
				) ||
				[...previousBindings].some(([name, previous]) => {
					const current = stack.bindings[name];
					return (
						!Array.isArray(current) ||
						current.length < previous.length ||
						previous.some((binding, index) => current[index] !== binding)
					);
				}) ||
				Object.entries(stack.bindings).some(([name, current]) => {
					const previous = previousBindings.get(name);
					return (
						!ownedResources.has(name) &&
						(previous === undefined || current.length !== previous.length)
					);
				})
			)
				throw new AlchemyIacError(
					"MAPPING_INCOMPLETE",
					`mapping for ${row.declaration.name} changed the stack outside its reported resources`,
				);
			if (mapped.binding !== undefined) {
				if (
					mapped.primary !== undefined ||
					mapped.resources.length !== 0 ||
					mapped.boundEntrypoint !== undefined ||
					mapped.boundDependencies.length !== row.dependencies.length ||
					new Set(mapped.boundDependencies).size !== row.dependencies.length ||
					!resources.every(stillRegistered) ||
					row.dependencies.some(
						(name) => !mapped.boundDependencies.includes(name),
					) ||
					resourceWrites !== previousResourceWrites ||
					actionWrites !== previousActionWrites ||
					!bindingsUnchanged() ||
					!dataRecord(mapped.binding.descriptor) ||
					!validName(mapped.binding.type) ||
					!validName(mapped.binding.bindingId) ||
					!row.mapper.bindingTypes?.includes(mapped.binding.type) ||
					!supportCallable(mapped.binding.attach)
				)
					throw new AlchemyIacError(
						"MAPPING_INCOMPLETE",
						`binding mapping for ${row.declaration.name} is invalid`,
					);
				bindings[row.declaration.name] = Object.freeze({ ...mapped.binding });
				continue;
			}
			const shared = mapped.sharedDependency ?? mapped.sharedPrimitive;
			if (
				resources.length + mapped.resources.length > 256 ||
				(mapped.sharedDependency !== undefined &&
					mapped.sharedPrimitive !== undefined) ||
				(shared === undefined &&
					(mapped.resources.length === 0 ||
						!mapped.resources.includes(mapped.primary))) ||
				(shared !== undefined &&
					(!validName(shared) ||
						(mapped.sharedDependency !== undefined &&
							(!row.dependencies.includes(shared) ||
								dependencies[shared] !== mapped.primary)) ||
						(mapped.sharedPrimitive !== undefined &&
							(row.mapper.validateGraph === undefined ||
								primary[shared] !== mapped.primary)) ||
						mapped.resources.length !== 0 ||
						resourceWrites !== previousResourceWrites ||
						actionWrites !== previousActionWrites ||
						!bindingsUnchanged() ||
						!isResource(mapped.primary) ||
						!row.mapper.resourceTypes.includes(mapped.primary.Type) ||
						!stillRegistered(mapped.primary))) ||
				!resources.every(stillRegistered) ||
				mapped.boundEntrypoint !== row.entrypoint ||
				mapped.boundDependencies.length !== row.dependencies.length ||
				new Set(mapped.boundDependencies).size !== row.dependencies.length ||
				row.dependencies.some(
					(name) => !mapped.boundDependencies.includes(name),
				)
			)
				throw new AlchemyIacError(
					"MAPPING_INCOMPLETE",
					`mapping for ${row.declaration.name} did not bind its full declaration`,
				);
			const group: ResourceLike[] = [];
			for (const resource of mapped.resources) {
				if (
					!isResource(resource) ||
					!validName(resource.FQN) ||
					!ownedResources.has(resource.FQN) ||
					!stillRegistered(resource) ||
					!row.mapper.resourceTypes.includes(resource.Type) ||
					fqns.has(resource.FQN)
				)
					throw new AlchemyIacError(
						"MAPPING_INCOMPLETE",
						`mapping for ${row.declaration.name} returned an unsupported or duplicate Alchemy resource`,
					);
				fqns.add(resource.FQN);
				resources.push(resource);
				group.push(resource);
			}
			if (
				[...ownedResources].some(
					(name) =>
						!previousResources.has(name) &&
						!mapped.resources.some((resource) => resource.FQN === name),
				)
			)
				throw new AlchemyIacError(
					"MAPPING_INCOMPLETE",
					`mapping for ${row.declaration.name} registered an unreported Alchemy resource`,
				);
			if (Object.keys(bindingDependencies).length > 0 && !bindingsUnchanged())
				throw new AlchemyIacError(
					"MAPPING_INCOMPLETE",
					"binding owner changed native bindings before attachment",
				);
			for (const name of Object.keys(bindingDependencies)) {
				const binding = bindings[name];
				if (binding === undefined)
					throw new AlchemyIacError(
						"MAPPING_INCOMPLETE",
						"binding definition is unavailable",
					);
				const before = new Map(
					Object.entries(stack.bindings).map(([key, value]) => [
						key,
						[...value],
					]),
				);
				const beforeResourceWrites = resourceWrites;
				const beforeActionWrites = actionWrites;
				yield* binding
					.attach(mapped.primary)
					.pipe(Effect.provideService(StackContext, guardedStack));
				const after = Object.entries(stack.bindings);
				const owner = stack.bindings[mapped.primary.FQN];
				const prior = before.get(mapped.primary.FQN) ?? [];
				if (
					resourceWrites !== beforeResourceWrites ||
					actionWrites !== beforeActionWrites ||
					owner === undefined ||
					owner.length !== prior.length + 1 ||
					!prior.every((value, index) => owner[index] === value) ||
					owner[prior.length] === undefined ||
					owner[prior.length]?.sid !== binding.bindingId ||
					prior.some((value) => value.sid === owner[prior.length]?.sid) ||
					[...before].some(
						([key]) =>
							key !== mapped.primary.FQN && !Object.hasOwn(stack.bindings, key),
					) ||
					after.some(
						([key, value]) =>
							key !== mapped.primary.FQN &&
							(before.get(key)?.length !== value.length ||
								!before
									.get(key)
									?.every((item, index) => item === value[index])),
					)
				)
					throw new AlchemyIacError(
						"MAPPING_INCOMPLETE",
						`binding ${name} was not attached exactly to its owner`,
					);
				attachedBindings.add(name);
			}
			primary[row.declaration.name] = mapped.primary;
			groups[row.declaration.name] = Object.freeze(
				shared === undefined ? group : [mapped.primary],
			);
		}
		if (Object.keys(bindings).some((name) => !attachedBindings.has(name)))
			throw new AlchemyIacError(
				"MAPPING_INCOMPLETE",
				"a binding-only primitive has no owner",
			);
		const bindingValues: Record<string, AlchemyBindingValue> =
			Object.create(null);
		for (const [name, binding] of Object.entries(bindings))
			bindingValues[name] = Object.freeze({
				type: binding.type,
				bindingId: binding.bindingId,
				descriptor: binding.descriptor,
			});
		return { primary, bindings: Object.freeze(bindingValues), resources };
	});
}
