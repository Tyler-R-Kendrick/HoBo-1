/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-object-parameters, anti-slop/require-safety-comment-for-type-assertion */
import { randomUUID } from "node:crypto";
import { types } from "node:util";
import { DurableObject, DurableObjectState } from "@alchemy.run/rivet";
import { PlatformDeclaration } from "@alchemy.run/rivet/DurableObject";
import type { PoolHost } from "@alchemy.run/rivet/Host";
import type { BindleKvClaim } from "@hobo/runtime-core/bindle-kv-host";
import { instantiateBindleWebSocketApplication } from "@hobo/runtime-core/bindle-websocket-application";
import type { BindleWebSocketAsyncComponent } from "@hobo/runtime-core/bindle-websocket-component";
import {
	type BindleWebSocketDefinition,
	compileBindleWebSocketDefinitionGrant,
} from "@hobo/runtime-core/bindle-websocket-grants";
import {
	assertWebSocketCallbackLimits,
	type WebSocketCallbackLimits,
} from "@hobo/runtime-core/websocket-component-callbacks";
import {
	createWebSocketWitHost,
	type WebSocketWitHostOptions,
} from "@hobo/runtime-core/websocket-wit-host";
import * as Effect from "effect/Effect";
import type * as Layer from "effect/Layer";
import type { RivetDurableObjectKvOptions } from "./rivet-durable-object-kv.js";
import {
	createRivetWebSocketDurableHandlers,
	type RivetWebSocketObservation,
} from "./rivet-websocket-durable-handlers.js";
import {
	captureRivetWebSocketKvGraph,
	startRivetWebSocketKvActivation,
} from "./rivet-websocket-kv-activation.js";
import {
	createRivetWebSocketOutboundDriver,
	type RivetWebSocketOutboundOptions,
} from "./rivet-websocket-outbound.js";

type Host = ReturnType<typeof createWebSocketWitHost>;
export interface RivetWebSocketKvBinding {
	readonly resourceName: string;
	readonly allow: readonly string[];
	readonly namespace: string;
	readonly verify: (claim: BindleKvClaim) => boolean;
	readonly storageOptions: RivetDurableObjectKvOptions;
	readonly scopeLimits: {
		readonly maxInFlight: number;
		readonly timeoutMs: number;
		readonly verify: (claim: BindleKvClaim) => boolean;
	};
}
interface NativeWebSocketIdentity {
	readonly kind: "websocket" | "websocket-kv";
	readonly definition: BindleWebSocketDefinition;
	readonly id: string;
	readonly main: string;
	readonly handler: string;
	readonly bindleName: string;
	readonly applicationName: string;
	readonly allow: readonly string[];
	readonly digest: string;
	readonly instantiate: object;
	readonly pool: object;
	readonly declaration: object;
	readonly kv?: RivetWebSocketKvBinding;
	readonly outbound: RivetWebSocketOutboundOptions | undefined;
}
const identities = new WeakMap<object, NativeWebSocketIdentity>();
function remember(
	object: object,
	input: Omit<NativeWebSocketIdentity, "declaration">,
): void {
	const declaration = Object.getOwnPropertyDescriptor(
		object,
		PlatformDeclaration,
	)?.value;
	if (
		(typeof declaration !== "object" && typeof declaration !== "function") ||
		declaration === null ||
		types.isProxy(declaration)
	)
		throw new TypeError("rivet_websocket.invalid_declaration");
	identities.set(object, Object.freeze({ ...input, declaration }));
}
export function inspectRivetWebSocketDurableObject(
	value: unknown,
): NativeWebSocketIdentity | undefined {
	if (typeof value !== "function" || types.isProxy(value)) return undefined;
	const identity = identities.get(value);
	if (!identity) return undefined;
	const id = Object.getOwnPropertyDescriptor(value, "LogicalId");
	const declaration = Object.getOwnPropertyDescriptor(
		value,
		PlatformDeclaration,
	);
	if (
		!id ||
		!Object.hasOwn(id, "value") ||
		id.value !== identity.id ||
		!declaration ||
		!Object.hasOwn(declaration, "value") ||
		declaration.value !== identity.declaration
	)
		return undefined;
	return identity;
}
export function own(value: unknown, key: string): unknown {
	if (typeof value !== "object" || value === null || types.isProxy(value))
		return undefined;
	const field = Object.getOwnPropertyDescriptor(value, key);
	return field && Object.hasOwn(field, "value") && field.enumerable
		? field.value
		: undefined;
}
export function validateRivetWebSocketReplay(
	definition: BindleWebSocketDefinition,
	name: string,
): void {
	const resources = own(definition, "resources");
	const application = own(resources, name);
	const annotations = own(application, "annotations");
	if (
		!Array.isArray(annotations) ||
		types.isProxy(annotations) ||
		Object.getPrototypeOf(annotations) !== Array.prototype ||
		annotations.length > 1 ||
		Reflect.ownKeys(annotations).length !== annotations.length + 1
	)
		throw new TypeError("rivet_websocket.unsupported_application");
	for (let index = 0; index < annotations.length; index++) {
		const annotation = own(annotations, String(index));
		const config = own(annotation, "config");
		if (
			own(annotation, "provider") !== "hobo" ||
			own(annotation, "option") !== "session-replay" ||
			own(config, "enabled") !== false
		)
			throw new TypeError("rivet_websocket.unsupported_application");
	}
}
function validateApplication(
	definition: BindleWebSocketDefinition,
	name: string,
): void {
	validateRivetWebSocketReplay(definition, name);
	const application = own(own(definition, "resources"), name);
	const dependencies = own(application, "dependsOn");
	const edges = own(definition, "edges");
	if (
		!Array.isArray(dependencies) ||
		types.isProxy(dependencies) ||
		dependencies.length !== 0 ||
		!Array.isArray(edges) ||
		types.isProxy(edges)
	)
		throw new TypeError("rivet_websocket.unsupported_application");
	for (let index = 0; index < edges.length; index++)
		if (own(own(edges, String(index)), "from") === name)
			throw new TypeError("rivet_websocket.unsupported_application");
}
export function captureRivetWebSocketComponent<Imports>(component: {
	readonly digest: string;
	readonly imports: readonly string[];
	readonly instantiate: (imports: Imports) => unknown | Promise<unknown>;
}) {
	if (
		typeof component !== "object" ||
		component === null ||
		types.isProxy(component)
	)
		throw new TypeError("rivet_websocket.invalid_component");
	const fields = ["digest", "imports", "instantiate"] as const;
	if (Reflect.ownKeys(component).length !== fields.length)
		throw new TypeError("rivet_websocket.invalid_component");
	for (const field of fields) {
		const property = Object.getOwnPropertyDescriptor(component, field);
		if (!property?.enumerable || !Object.hasOwn(property, "value"))
			throw new TypeError("rivet_websocket.invalid_component");
	}
	const { digest, imports, instantiate } = component;
	if (
		!Array.isArray(imports) ||
		types.isProxy(imports) ||
		imports.length > 64 ||
		Reflect.ownKeys(imports).length !== imports.length + 1
	)
		throw new TypeError("rivet_websocket.invalid_component");
	const captured: string[] = [];
	for (let index = 0; index < imports.length; index++) {
		const entry = Object.getOwnPropertyDescriptor(imports, String(index));
		if (
			!entry?.enumerable ||
			!Object.hasOwn(entry, "value") ||
			typeof entry.value !== "string"
		)
			throw new TypeError("rivet_websocket.invalid_component");
		captured.push(entry.value);
	}
	return Object.freeze({
		digest,
		imports: Object.freeze(captured),
		instantiate,
	});
}
export function createRivetWebSocketDurableObject<PoolRequirements>(options: {
	readonly id: string;
	readonly main: string;
	readonly handler?: string;
	readonly pool: Layer.Layer<PoolHost, never, PoolRequirements>;
	readonly definition: BindleWebSocketDefinition;
	readonly applicationName: string;
	readonly limits: WebSocketWitHostOptions["limits"];
	readonly callbackLimits: WebSocketCallbackLimits;
	readonly component: BindleWebSocketAsyncComponent<unknown>;
	readonly verify: (
		component: BindleWebSocketAsyncComponent<unknown>,
		host: Host["wit"],
	) => boolean;
	readonly startupTimeoutMs?: number;
	readonly outbound?: RivetWebSocketOutboundOptions | undefined;
	readonly nextConnection: () => {
		readonly id: string;
		readonly metadata: { readonly path: string; readonly protocol?: string };
	};
	readonly observe: (observation: RivetWebSocketObservation) => void;
}) {
	const grant = compileBindleWebSocketDefinitionGrant(
		options.definition,
		options.applicationName,
	);
	validateApplication(options.definition, options.applicationName);
	if (grant.allow.includes("connect") && options.outbound === undefined)
		throw new TypeError("rivet_websocket.unsupported_connect");
	const outbound =
		options.outbound === undefined
			? undefined
			: snapshot(options.outbound, ["verify", "pendingFrames"]);
	if (outbound !== undefined)
		createRivetWebSocketOutboundDriver({
			...outbound,
			frameBytes: options.limits.frameBytes,
		});
	const {
		id,
		main,
		handler,
		pool,
		nextConnection,
		observe,
		verify,
		startupTimeoutMs,
	} = options;
	const component = captureRivetWebSocketComponent(options.component);
	if (
		handler !== undefined &&
		(typeof handler !== "string" ||
			!/^[A-Za-z_$][A-Za-z0-9_$]{0,199}$/u.test(handler))
	)
		throw new TypeError("rivet_websocket.invalid_handler");
	const limits = Object.freeze({ ...options.limits });
	const callbackLimits = Object.freeze({ ...options.callbackLimits });
	const instance = Effect.promise(async () => {
		const outboundDriver =
			outbound === undefined
				? undefined
				: createRivetWebSocketOutboundDriver({
						...outbound,
						frameBytes: limits.frameBytes,
					});
		const host = createWebSocketWitHost({
			scope: randomUUID(),
			limits,
			allow: grant.allow,
			outboundDriver,
		});
		const started = await instantiateBindleWebSocketApplication(host, {
			component,
			verify,
			callbacks: callbackLimits,
			timeoutMs: startupTimeoutMs ?? 30_000,
		});
		if (started.status !== "started")
			throw new Error(`rivet_websocket.start.${started.status}`);
		return {
			...createRivetWebSocketDurableHandlers(host, started.callbacks, {
				nextConnection,
				observe,
			}),
		};
	});
	const object = DurableObject<never>()(
		id,
		{ main, handler: handler ?? "default" },
		Effect.succeed(instance).pipe(Effect.provide(pool)),
	);
	remember(object, {
		kind: "websocket",
		definition: options.definition,
		id,
		main,
		handler: handler ?? "default",
		bindleName: options.definition.name,
		applicationName: options.applicationName,
		allow: grant.allow,
		digest: component.digest,
		instantiate: component.instantiate,
		pool,
		outbound,
	});
	return object;
}
type ActivationOptions = Parameters<typeof startRivetWebSocketKvActivation>[0];
function snapshot<T extends object>(value: T, keys: readonly (keyof T)[]): T {
	if (
		typeof value !== "object" ||
		value === null ||
		types.isProxy(value) ||
		Reflect.ownKeys(value).length !== keys.length
	)
		throw new TypeError("rivet_websocket_kv.invalid_options");
	const copy = Object.create(null);
	for (const key of keys) {
		const field = Object.getOwnPropertyDescriptor(value, key);
		if (!field?.enumerable || !Object.hasOwn(field, "value"))
			throw new TypeError("rivet_websocket_kv.invalid_options");
		Object.defineProperty(copy, key, { value: field.value, enumerable: true });
	}
	return Object.freeze(copy) as T;
}
export function createRivetWebSocketKvDurableObject<PoolRequirements>(
	options: Omit<ActivationOptions, "graph" | "storage"> & {
		readonly id: string;
		readonly main: string;
		readonly handler?: string;
		readonly pool: Layer.Layer<PoolHost, never, PoolRequirements>;
		readonly definition: BindleWebSocketDefinition;
		readonly applicationName: string;
		readonly nextConnection: () => {
			readonly id: string;
			readonly metadata: { readonly path: string; readonly protocol?: string };
		};
		readonly observe: (observation: RivetWebSocketObservation) => void;
	},
) {
	const {
		id,
		main,
		handler,
		pool,
		definition,
		applicationName,
		nextConnection,
		observe,
	} = options;
	if (
		handler !== undefined &&
		(typeof handler !== "string" ||
			!/^[A-Za-z_$][A-Za-z0-9_$]{0,199}$/u.test(handler))
	)
		throw new TypeError("rivet_websocket.invalid_handler");
	const graph = captureRivetWebSocketKvGraph(
		{
			bindleName: definition.name,
			applicationName,
			resources: definition.resources,
			edges: definition.edges,
		},
		options.resourceName,
		options.outbound !== undefined,
	);
	validateRivetWebSocketReplay(definition, applicationName);
	const activation = Object.freeze({
		resourceName: options.resourceName,
		storageOptions: snapshot(options.storageOptions, [
			"namespace",
			"maxInFlight",
			"timeoutMs",
		]),
		scopeLimits: snapshot(options.scopeLimits, [
			"maxInFlight",
			"timeoutMs",
			"verify",
		]),
		socketLimits: snapshot(options.socketLimits, [
			"connections",
			"topicsPerConnection",
			"frameBytes",
			"inFlight",
			"sendTimeoutMs",
		]),
		callbackLimits: snapshot(options.callbackLimits, ["inFlight", "timeoutMs"]),
		component: captureRivetWebSocketComponent(options.component),
		verify: options.verify,
		startupTimeoutMs: options.startupTimeoutMs ?? 30_000,
		outbound:
			options.outbound === undefined
				? undefined
				: snapshot(options.outbound, ["verify", "pendingFrames"]),
	});
	assertWebSocketCallbackLimits(activation.callbackLimits);
	if (activation.outbound !== undefined)
		createRivetWebSocketOutboundDriver({
			...activation.outbound,
			frameBytes: activation.socketLimits.frameBytes,
		});
	const instance = Effect.gen(function* () {
		const state = yield* DurableObjectState;
		return yield* Effect.promise(async () => {
			const started = await startRivetWebSocketKvActivation({
				...activation,
				graph,
				storage: state.storage,
			});
			if (started.status !== "started")
				throw new Error(`rivet_websocket_kv.start.${started.status}`);
			return {
				...createRivetWebSocketDurableHandlers(
					started.host,
					started.callbacks,
					{ nextConnection, observe },
				),
			};
		});
	});
	const object = DurableObject<never>()(
		id,
		{ main, handler: handler ?? "default" },
		Effect.succeed(instance).pipe(Effect.provide(pool)),
	);
	const store = graph.resources[activation.resourceName];
	const socket = graph.resources[applicationName];
	if (!store || !socket)
		throw new TypeError("rivet_websocket_kv.unsupported_graph");
	remember(object, {
		kind: "websocket-kv",
		definition,
		id,
		main,
		handler: handler ?? "default",
		bindleName: graph.bindleName,
		applicationName,
		allow: socket.declaredAllow,
		digest: activation.component.digest,
		instantiate: activation.component.instantiate,
		pool,
		outbound: activation.outbound,
		kv: Object.freeze({
			resourceName: activation.resourceName,
			allow: store.declaredAllow,
			namespace: activation.storageOptions.namespace,
			verify: activation.scopeLimits.verify,
			storageOptions: activation.storageOptions,
			scopeLimits: activation.scopeLimits,
		}),
	});
	return object;
}

/* oxlint-enable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns */
