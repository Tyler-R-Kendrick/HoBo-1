import type { NotificationPort } from "@hobo/core/notification";
import {
	compareCodeUnits,
	createBoundaryDeferred,
	observeBoundary,
} from "@hobo/iac-alchemy/worker-boundary";
import type {
	BindleForAlchemy,
	PrimitiveDeclaration,
} from "@hobo/iac-alchemy-contracts/bindle-contract";
import {
	type AsyncBucketWitHost,
	type BindleBucketClaim,
	createBindleBucketScopeFromWit,
} from "@hobo/runtime-core/bindle-bucket-host";
import {
	type AsyncKvWitHost,
	type BindleKvClaim,
	createBindleKvScopeFromWit,
} from "@hobo/runtime-core/bindle-kv-host";
import { composeDurableMessagingWitHosts } from "@hobo/runtime-core/durable-messaging-host";
import {
	quarantineCloudflareNative,
	releaseCloudflareNative,
	reserveCloudflareNative,
} from "./cloudflare-capacity.js";
import type {
	CloudflareD1DocumentDatabase,
	createCloudflareD1DocumentScope,
} from "./cloudflare-d1-document.js";
import type {
	CloudflareD1QueueDatabase,
	createCloudflareD1QueueScope,
} from "./cloudflare-d1-queue.js";
import type { createCloudflareD1TopicBusScope } from "./cloudflare-d1-topic-bus-runtime.js";
import type { createCloudflareFlagshipHost } from "./cloudflare-flagship-host.js";
import { createCloudflareKvWitHost } from "./cloudflare-kv-wit.js";
import {
	type CloudflareR2Store,
	createCloudflareR2Store,
} from "./cloudflare-r2-client.js";
import {
	type CloudflareR2Grant,
	cloudflareR2Grant,
	cloudflareR2Option,
} from "./cloudflare-r2-protocol.js";
import { createCloudflareR2WitHost } from "./cloudflare-r2-wit.js";

export type {
	CloudflareR2Object,
	CloudflareR2Store,
} from "./cloudflare-r2-client.js";
export {
	CLOUDFLARE_R2_MAX_CONTENT_TYPE_BYTES,
	CLOUDFLARE_R2_MAX_KEY_BYTES,
	CLOUDFLARE_R2_MAX_OBJECT_BYTES,
	CloudflareR2Error,
	type CloudflareR2Grant,
	cloudflareR2Digest,
} from "./cloudflare-r2-protocol.js";

import {
	CLOUDFLARE_KV_MAX_VALUE_BYTES,
	CloudflareKvError,
	type CloudflareKvGrant,
	type CloudflareKvMode,
	cloudflareEventualKv,
	cloudflareKvGrant,
	encodeCloudflareKvKey,
	readCloudflareKvBytes,
} from "./cloudflare-kv-protocol.js";
import { awaitCloudflareNative } from "./cloudflare-native-await.js";
import { observeCloudflareNativePromise } from "./cloudflare-native-promise.js";
import {
	type CloudflareEmailBinding,
	type CloudflareNotificationGrant,
	cloudflareNotificationBindingName,
	cloudflareNotificationGrant,
	createCloudflareNotificationPublisher,
} from "./cloudflare-notification.js";
import {
	type CloudflareNotificationWitHost,
	createCloudflareNotificationWitHost,
} from "./cloudflare-notification-wit.js";
import {
	cloudflareAbortSignal,
	cloudflareDiscardResponse,
	cloudflareHeaders,
	cloudflareNonThenable,
	cloudflareProtectResponse,
	cloudflareRequestInit,
	cloudflareResponseBody,
	cloudflareResponseStatus,
} from "./cloudflare-web-options.js";

export {
	CLOUDFLARE_KV_MAX_KEY_BYTES,
	CLOUDFLARE_KV_MAX_VALUE_BYTES,
	CloudflareKvError,
	type CloudflareKvGrant,
	type CloudflareKvMode,
} from "./cloudflare-kv-protocol.js";

const hasOwnDescriptor = Object.hasOwn;
const getKvNative = Reflect.get;
const applyKvNative = Reflect.apply;
const NativeRequest = Request;
const NativeAbortController = AbortController;
const NativeBytes = Uint8Array;
const isView = ArrayBuffer.isView;
const hasInstance = Function.prototype[Symbol.hasInstance];
const bytePrototype = Object.getPrototypeOf(NativeBytes.prototype);
const byteLength = Object.getOwnPropertyDescriptor(
	bytePrototype,
	"byteLength",
)?.get;
const byteBuffer = Object.getOwnPropertyDescriptor(
	bytePrototype,
	"buffer",
)?.get;
const ownDescriptor = Object.getOwnPropertyDescriptor;
const abortController = AbortController.prototype.abort;

type Json =
	| string
	| number
	| boolean
	| null
	| Json[]
	| { readonly [key: string]: Json };
type FetchHandler = (request: Request) => Response | Promise<Response>;
type EntrypointResult =
	| Json
	| { readonly [key: string]: Json | undefined }
	| FetchHandler
	| { readonly fetch: FetchHandler };

export interface CloudflareContextRef {
	connector(...args: never[]): object;
}

export interface CloudflareConnectorBinding {
	readonly kind: "connector";
}

export interface CloudflareBindleContext extends CloudflareContextRef {
	connector(binding: CloudflareConnectorBinding): never;
}

export type CloudflareBindleEntrypoint = (
	context?: CloudflareBindleContext,
) => EntrypointResult;

export type CloudflareBindingDescriptor = {
	readonly name: string;
	readonly env: string;
	readonly allow: readonly string[];
} & (
	| { readonly kind: "service" }
	| { readonly kind: "flagship" }
	| {
			readonly kind: "notification";
			readonly grant: CloudflareNotificationGrant;
	  }
	| { readonly kind: "d1-queue" }
	| { readonly kind: "d1-topic"; readonly topics: readonly string[] }
	| { readonly kind: "d1-document" }
	| {
			readonly kind: "external";
			readonly endpoints: readonly Readonly<{ name: string; url: string }>[];
	  }
	| {
			readonly kind: "kv";
			readonly mode: CloudflareKvMode;
			readonly grantEpoch: string;
			readonly namespaceEpoch: string;
	  }
	| {
			readonly kind: "r2";
			readonly grantEpoch: string;
			readonly bucketEpoch: string;
	  }
);

export interface CloudflareWorkerDescription {
	readonly bindleName: string;
	readonly resourceName: string;
	readonly entrypoint: CloudflareBindleEntrypoint;
	readonly bindings: readonly CloudflareBindingDescriptor[];
}

export interface CloudflareWorker {
	fetch(
		request: Request,
		environment: CloudflareEnvironment,
	): Promise<Response>;
}

export interface CloudflareService {
	fetch(request: Request): Promise<Response>;
}

export interface CloudflareResources {
	service(name: string): CloudflareService;
	flag(
		name: string,
	): ReturnType<
		ReturnType<typeof createCloudflareFlagshipHost>["createFlagScope"]
	>["wit"];
	external(name: string): Readonly<Record<string, string>>;
	notification(name: string): NotificationPort;
	notificationWit(name: string): CloudflareNotificationWitHost;
	data(
		name: string,
	): Omit<
		ReturnType<CloudflareWorkerDocumentHost["createDocumentScope"]>,
		"revoke"
	>;
	queue(name: string): ReturnType<typeof createCloudflareD1QueueScope>["queue"];
	topic(
		name: string,
	): ReturnType<ReturnType<typeof createCloudflareD1TopicBusScope>["topic"]>;
	topicWit(
		name: string,
	): ReturnType<typeof createCloudflareD1TopicBusScope>["host"];
	topicsWit(): ReturnType<typeof createCloudflareD1TopicBusScope>["host"];

	kv(name: string): CloudflareKvStore;
	kvWit(name: string): AsyncKvWitHost;
	kvComponentScope(
		name: string,
		options: {
			readonly maxInFlight: number;
			readonly timeoutMs: number;
			readonly verify: (claim: BindleKvClaim) => boolean;
		},
	): ReturnType<typeof createBindleKvScopeFromWit>;

	bucket(name: string): CloudflareR2Store;
	bucketWit(name: string): AsyncBucketWitHost;
	bucketComponentScope(
		name: string,
		options: {
			readonly maxInFlight: number;
			readonly timeoutMs: number;
			readonly verify: (claim: BindleBucketClaim) => boolean;
		},
	): ReturnType<typeof createBindleBucketScopeFromWit>;
}

export interface CloudflareKvStore {
	get(key: string): Promise<Uint8Array | undefined>;
	exists(key: string): Promise<boolean>;
	set(entry: {
		readonly key: string;
		readonly value: Uint8Array;
	}): Promise<void>;
	delete(key: string): Promise<void>;
}

const contexts = new WeakMap<object, CloudflareResources>();
const workers = new WeakMap<object, CloudflareWorkerDescription>();

export interface CloudflareWorkerQueueHost {
	readonly createQueueScope: (input: {
		readonly database: CloudflareD1QueueDatabase;
		readonly resourceName: string;
		readonly bindleName: string;
		readonly applicationName: string;
		readonly allow: readonly string[];
		readonly current: () => boolean;
	}) => ReturnType<typeof createCloudflareD1QueueScope>;
}

export interface CloudflareWorkerTopicHost {
	readonly createTopicScope: (input: {
		readonly database: CloudflareD1QueueDatabase;
		readonly bindleName: string;
		readonly applicationName: string;
		readonly current: () => boolean;
		readonly bindings: readonly {
			readonly name: string;
			readonly allow: readonly string[];
		}[];
	}) => ReturnType<typeof createCloudflareD1TopicBusScope>;
}

export interface CloudflareWorkerDocumentHost {
	readonly createDocumentScope: (input: {
		readonly database: CloudflareD1DocumentDatabase;
		readonly resourceName: string;
		readonly bindleName: string;
		readonly applicationName: string;
		readonly allow: readonly string[];
		readonly current: () => boolean;
	}) => Pick<
		ReturnType<typeof createCloudflareD1DocumentScope>,
		"records" | "initialize" | "revoke"
	>;
}

export interface CloudflareWorkerFlagHost {
	readonly createFlagScope: ReturnType<
		typeof createCloudflareFlagshipHost
	>["createFlagScope"];
}

export interface CloudflareWorkerNotificationHost {
	readonly verifyNotification: (input: {
		readonly binding: CloudflareEmailBinding;
		readonly grant: CloudflareNotificationGrant;
		readonly resourceName: string;
		readonly bindleName: string;
		readonly applicationName: string;
	}) => boolean;
}

export type CloudflareWorkerHost = Partial<
	CloudflareWorkerFlagHost &
		CloudflareWorkerQueueHost &
		CloudflareWorkerTopicHost &
		CloudflareWorkerDocumentHost &
		CloudflareWorkerNotificationHost
>;

function revokeQueueRequest(scope: {
	active: boolean;
	readonly scopes: { revoke(): void }[];
}) {
	scope.active = false;
	let failed = false;
	for (const queue of scope.scopes) {
		try {
			queue.revoke();
		} catch {
			failed = true;
		}
	}
	if (failed) throw new Error("queue scope revocation failed");
}

export function withCloudflareR2<Requirements>(
	bindle: BindleForAlchemy<CloudflareBindleEntrypoint, Requirements>,
	grants: Readonly<Record<string, CloudflareR2Grant>>,
): BindleForAlchemy<CloudflareBindleEntrypoint, Requirements> {
	/* oxlint-disable-next-line anti-slop/no-runtime-typeof -- SAFETY: target options cross the application boundary. */
	if (typeof grants !== "object" || grants === null || Array.isArray(grants))
		throw new Error("explicit R2 target choices must be bounded and nonempty");
	const choices = Object.getOwnPropertyDescriptors(grants);
	if (
		Object.getOwnPropertySymbols(grants).length !== 0 ||
		Object.keys(choices).length === 0 ||
		Object.keys(choices).length > 256
	)
		throw new Error("explicit R2 target choices must be bounded and nonempty");
	const declarations: Record<string, PrimitiveDeclaration> =
		Object.create(null);
	for (const [resourceName, declaration] of Object.entries(bindle.resources)) {
		const choice = choices[resourceName];
		if (choice === undefined) {
			declarations[resourceName] = declaration;
			continue;
		}
		if (
			!("value" in choice) ||
			!choice.enumerable ||
			declaration.kind !== "bucket" ||
			declaration.annotations.length !== 0
		)
			throw new Error(
				"R2 target choice does not match an unannotated bucket resource",
			);
		declarations[resourceName] = Object.freeze({
			...declaration,
			annotations: Object.freeze([cloudflareR2Option(choice.value)]),
		});
	}
	if (Object.keys(choices).some((key) => !Object.hasOwn(declarations, key)))
		throw new Error("R2 target choice names an unknown resource");
	const view = {
		name: bindle.name,
		resources: Object.freeze(declarations),
		edges: bindle.edges,
		requirements: bindle.requirements,
		entrypoint: (resourceName: string) => bindle.entrypoint(resourceName),
	};
	return bindle.connectors === undefined
		? Object.freeze(view)
		: Object.freeze({ ...view, connectors: bindle.connectors });
}

export function withCloudflareEventualKv<Requirements>(
	bindle: BindleForAlchemy<CloudflareBindleEntrypoint, Requirements>,
	modes: Readonly<Record<string, CloudflareKvGrant>>,
): BindleForAlchemy<CloudflareBindleEntrypoint, Requirements> {
	const choices = Object.getOwnPropertyDescriptors(modes);
	if (
		Object.getOwnPropertySymbols(modes).length !== 0 ||
		Object.keys(choices).length === 0 ||
		Object.keys(choices).length > 256
	)
		throw new Error("explicit KV target choices must be bounded and nonempty");
	const declarations: Record<string, PrimitiveDeclaration> =
		Object.create(null);
	for (const [resourceName, declaration] of Object.entries(bindle.resources)) {
		const choice = hasOwnDescriptor(choices, resourceName)
			? choices[resourceName]
			: undefined;
		if (choice === undefined) {
			declarations[resourceName] = declaration;
			continue;
		}
		if (
			!hasOwnDescriptor(choice, "value") ||
			!choice.enumerable ||
			declaration.kind !== "kv" ||
			declaration.annotations.length !== 0
		)
			throw new Error(
				"KV target choice does not match an unannotated KV resource",
			);
		declarations[resourceName] = Object.freeze({
			...declaration,
			annotations: Object.freeze([cloudflareEventualKv(choice.value)]),
		});
	}
	if (Object.keys(choices).some((key) => !Object.hasOwn(declarations, key)))
		throw new Error("KV target choice names an unknown resource");
	const view = {
		name: bindle.name,
		resources: Object.freeze(declarations),
		edges: bindle.edges,
		requirements: bindle.requirements,
		entrypoint: (resourceName: string) => bindle.entrypoint(resourceName),
	};
	return bindle.connectors === undefined
		? Object.freeze(view)
		: Object.freeze({ ...view, connectors: bindle.connectors });
}

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/no-reflect-get, anti-slop/no-reflect-apply -- SAFETY: Workers supplies an external env record; each selected binding and method is checked before invocation. */
export type CloudflareEnvironment = Readonly<Record<string, unknown>>;

const applyNative = Reflect.apply;
const getNative = Reflect.get;
const getWeakMap = WeakMap.prototype.get;
const setWeakMap = WeakMap.prototype.set;
const handlerDescriptor = Object.getOwnPropertyDescriptor;
const handlerHasOwn = Object.hasOwn;
const handlerPrototype = Object.getPrototypeOf;
const objectPrototype = Object.prototype;

function name(value: string): boolean {
	return (
		value.length > 0 &&
		value.length <= 200 &&
		value.trim() === value &&
		!/[\p{Cc}]/u.test(value)
	);
}

function invoke(
	environment: CloudflareEnvironment,
	binding: CloudflareBindingDescriptor,
	operation: string,
	...args: unknown[]
): Promise<import("@hobo/iac-alchemy/worker-boundary").BoundaryBox<unknown>> {
	let allowed = false;
	for (let index = 0; index < binding.allow.length; index++) {
		if (binding.allow[index] === operation) {
			allowed = true;
			break;
		}
	}
	if (!allowed)
		throw new Error(`operation is not allowed: ${binding.name}.${operation}`);
	const value = environment[binding.env];
	if (typeof value !== "object" || value === null)
		throw new Error(`native resource is unavailable: ${binding.name}`);
	const run = getNative(value, operation);
	if (typeof run !== "function")
		throw new Error(
			`native resource lacks the requested operation: ${binding.name}.${operation}`,
		);
	const lease = reserveCloudflareNative();
	if (lease === undefined) throw new Error("native capacity unavailable");
	const result = createBoundaryDeferred<unknown>();
	let output: unknown;
	try {
		output = applyNative(run, value, args);
	} catch (error) {
		quarantineCloudflareNative(lease);
		throw error;
	}
	if (cloudflareProtectResponse(output)) {
		result.resolve(output);
		observeBoundary(
			result.promise,
			() => releaseCloudflareNative(lease),
			() => {},
		);
	} else if (
		!observeCloudflareNativePromise(
			output,
			(value) => {
				if (!cloudflareProtectResponse(value)) {
					quarantineCloudflareNative(lease);
					result.reject(new Error("service returned an invalid response"));
					return;
				}
				result.resolve(value);
				releaseCloudflareNative(lease);
			},
			() => {
				releaseCloudflareNative(lease);
				result.reject(new Error("native resource request failed"));
			},
		)
	) {
		quarantineCloudflareNative(lease);
		throw new Error("native resource result could not be observed");
	}
	return result.promise;
}

function resources(
	bindings: readonly CloudflareBindingDescriptor[],
	environment: CloudflareEnvironment,
	bindleName: string,
	applicationName: string,
	queueHost: CloudflareWorkerHost | undefined,
	request: {
		active: boolean;
		readonly scopes: { revoke(): void }[];
	},
): CloudflareResources {
	const find = (name: string, kind: CloudflareBindingDescriptor["kind"]) => {
		for (let index = 0; index < bindings.length; index++) {
			const binding = bindings[index];
			if (
				binding !== undefined &&
				binding.name === name &&
				binding.kind === kind
			)
				return binding;
		}
		throw new Error(`resource is not bound: ${name}`);
	};
	const flagCache = new Map<
		string,
		ReturnType<
			ReturnType<typeof createCloudflareFlagshipHost>["createFlagScope"]
		>
	>();
	const queueCache = new Map<
		string,
		ReturnType<typeof createCloudflareD1QueueScope>["queue"]
	>();
	const topicCache = new Map<
		string,
		ReturnType<typeof createCloudflareD1TopicBusScope>
	>();
	let allTopics: ReturnType<typeof composeDurableMessagingWitHosts> | undefined;
	const dataCache = new Map<
		string,
		ReturnType<CloudflareWorkerDocumentHost["createDocumentScope"]>
	>();
	const notificationCache = new Map<string, CloudflareNotificationWitHost>();
	const topicScope = (name: string) => {
		if (!request.active || queueHost?.createTopicScope === undefined)
			throw new Error("topic request scope is unavailable");
		const binding = find(name, "d1-topic");
		if (binding.kind !== "d1-topic")
			throw new Error("topic binding is invalid");
		const group = binding.topics.map((member) => find(member, "d1-topic"));
		const database = environment[binding.env];
		if (
			typeof database !== "object" ||
			database === null ||
			group.some((item) => environment[item.env] !== database)
		)
			throw new Error("topic bus database is unavailable or inconsistent");
		const key = JSON.stringify(binding.topics);
		let scope = topicCache.get(key);
		if (scope === undefined) {
			scope = queueHost.createTopicScope({
				database: database as CloudflareD1QueueDatabase,
				bindleName,
				applicationName,
				current: () =>
					request.active &&
					group.every((item) => environment[item.env] === database),
				bindings: group.map(({ name, allow }) => ({ name, allow })),
			});
			request.scopes.push(scope);
			topicCache.set(key, scope);
		}
		return scope;
	};
	const result: CloudflareResources = {
		flag(name) {
			if (!request.active || queueHost?.createFlagScope === undefined)
				throw new Error("flag request scope is unavailable");
			const binding = find(name, "flagship");
			const native = environment[binding.env];
			if (typeof native !== "object" || native === null)
				throw new Error("Flagship binding is unavailable");
			const existing = flagCache.get(name);
			if (existing !== undefined) return existing.wit;
			const scope = queueHost.createFlagScope({
				native,
				resourceName: name,
				bindleName,
				applicationName,
				allow: binding.allow,
				current: () => request.active && environment[binding.env] === native,
			});
			request.scopes.push(scope);
			flagCache.set(name, scope);
			return scope.wit;
		},
		external(name) {
			if (!request.active)
				throw new Error("external request scope is unavailable");
			const binding = find(name, "external");
			if (binding.kind !== "external")
				throw new Error("external binding is invalid");
			const value = environment[binding.env];
			if (
				!Array.isArray(value) ||
				value.length !== 2 ||
				value[0] !== true ||
				value[1] !== JSON.stringify(binding.endpoints)
			)
				throw new Error("external endpoint binding is unavailable");
			const endpoints: Record<string, string> = Object.create(null);
			for (const endpoint of binding.endpoints)
				endpoints[endpoint.name] = endpoint.url;
			return Object.freeze(endpoints);
		},
		notificationWit(name) {
			if (!request.active)
				throw new Error("notification request scope is unavailable");
			const existing = notificationCache.get(name);
			if (existing !== undefined) return existing;
			const host = createCloudflareNotificationWitHost(
				result.notification(name),
				() => request.active,
			);
			notificationCache.set(name, host);
			request.scopes.push(host);
			return host;
		},
		notification(name) {
			if (!request.active || queueHost?.verifyNotification === undefined)
				throw new Error("notification request scope is unavailable");
			const binding = find(name, "notification");
			if (binding.kind !== "notification" || !binding.allow.includes("send"))
				throw new Error("notification send is not allowed");
			const native = environment[binding.env];
			if (typeof native !== "object" || native === null)
				throw new Error("notification binding is unavailable");
			const verify = queueHost.verifyNotification;
			return createCloudflareNotificationPublisher({
				grant: binding.grant,
				binding: native as CloudflareEmailBinding,
				verify: (grant, capability) => {
					if (
						!request.active ||
						environment[binding.env] !== native ||
						queueHost.verifyNotification !== verify
					)
						return false;
					return Reflect.apply(verify, queueHost, [
						{
							binding: capability,
							grant,
							resourceName: name,
							bindleName,
							applicationName,
						},
					]);
				},
			});
		},
		data(name) {
			if (!request.active || queueHost?.createDocumentScope === undefined)
				throw new Error("document request scope is unavailable");
			const binding = find(name, "d1-document");
			const database = environment[binding.env];
			if (typeof database !== "object" || database === null)
				throw new Error("document database is unavailable");
			const existing = dataCache.get(name);
			if (existing !== undefined) return existing;
			const scope = queueHost.createDocumentScope({
				database: database as CloudflareD1DocumentDatabase,
				resourceName: name,
				bindleName,
				applicationName,
				allow: binding.allow,
				current: () => request.active && environment[binding.env] === database,
			});
			request.scopes.push(scope);
			dataCache.set(name, scope);
			return scope;
		},
		topic(name) {
			return topicScope(name).topic(name);
		},
		topicWit(name) {
			return topicScope(name).host;
		},
		topicsWit() {
			if (!request.active)
				throw new Error("topic request scope is unavailable");
			if (allTopics === undefined) {
				const routes: Parameters<
					typeof composeDurableMessagingWitHosts
				>[0][number][] = [];
				for (const binding of bindings) {
					if (binding.kind === "d1-topic")
						routes.push({
							topic: binding.name,
							host: topicScope(binding.name).host,
						});
				}
				if (routes.length === 0)
					throw new Error("topic request scope is unavailable");
				allTopics = composeDurableMessagingWitHosts(routes);
				request.scopes.push(allTopics);
			}
			return allTopics.host;
		},
		queue(name) {
			if (!request.active || queueHost?.createQueueScope === undefined)
				throw new Error("queue request scope is unavailable");
			const binding = find(name, "d1-queue");
			const database = environment[binding.env];
			if (typeof database !== "object" || database === null)
				throw new Error("queue database is unavailable");
			const existing = queueCache.get(name);
			if (existing !== undefined) return existing;
			const scope = queueHost.createQueueScope({
				database: database as CloudflareD1QueueDatabase,
				resourceName: name,
				bindleName,
				applicationName,
				allow: binding.allow,
				current: () => request.active && environment[binding.env] === database,
			});
			request.scopes.push(scope);
			queueCache.set(name, scope.queue);
			return scope.queue;
		},
		kvWit(name) {
			return createCloudflareKvWitHost(result.kv(name));
		},
		kvComponentScope(name, options) {
			const binding = find(name, "kv");
			return createBindleKvScopeFromWit(
				{
					bindleName,
					applicationName,
					resources: {
						[applicationName]: {
							name: applicationName,
							kind: "application",
							declaredAllow: [],
							dependsOn: ["kv"],
						},
						[name]: {
							name,
							kind: "kv",
							declaredAllow: binding.allow,
							dependsOn: [],
						},
					},
					edges: [{ from: applicationName, to: name }],
				},
				name,
				result.kvWit(name),
				options,
			);
		},
		bucket(name) {
			const binding = find(name, "r2");
			return createCloudflareR2Store(environment[binding.env], binding.allow);
		},
		bucketWit(name) {
			const binding = find(name, "r2");
			return createCloudflareR2WitHost(
				createCloudflareR2Store(environment[binding.env], binding.allow),
			);
		},
		bucketComponentScope(name, options) {
			const binding = find(name, "r2");
			return createBindleBucketScopeFromWit(
				{
					bindleName,
					applicationName,
					resources: {
						[applicationName]: {
							name: applicationName,
							kind: "application",
							declaredAllow: [],
							dependsOn: ["bucket"],
						},
						[name]: {
							name,
							kind: "bucket",
							declaredAllow: binding.allow,
							dependsOn: [],
						},
					},
					edges: [{ from: applicationName, to: name }],
				},
				name,
				result.bucketWit(name),
				options,
			);
		},
		service(name) {
			const binding = find(name, "service");
			return {
				async fetch(request) {
					const response = (
						await invoke(environment, binding, "fetch", request)
					).value;
					if (!cloudflareProtectResponse(response))
						throw new Error("service returned an invalid response");
					return response;
				},
			};
		},
		kv(name) {
			const binding = find(name, "kv");
			const perform = async (
				operation: "get" | "set" | "delete",
				key: string,
				value?: Uint8Array,
			): Promise<Response> => {
				let allowed = false;
				for (let index = 0; index < binding.allow.length; index++) {
					if (binding.allow[index] === operation) {
						allowed = true;
						break;
					}
				}
				if (!allowed)
					throw new CloudflareKvError(
						"KV_OPERATION_DENIED",
						`operation is not allowed: ${operation}`,
					);
				const encoded = encodeCloudflareKvKey(key);
				if (operation === "set") {
					let valid = false;
					try {
						valid =
							value !== undefined &&
							isView(value) &&
							byteLength !== undefined &&
							applyKvNative(hasInstance, NativeBytes, [value]) &&
							applyKvNative(byteLength, value, []) <=
								CLOUDFLARE_KV_MAX_VALUE_BYTES;
					} catch {}
					if (!valid)
						throw new CloudflareKvError(
							"KV_VALUE_INVALID",
							"value must be bounded bytes",
						);
				}
				let dispatched = false;
				try {
					if (byteBuffer === undefined)
						throw new Error("byte buffer unavailable");
					const body =
						value === undefined
							? undefined
							: applyKvNative(byteBuffer, new NativeBytes(value), []);
					const controller = new NativeAbortController();
					const init = cloudflareRequestInit(
						cloudflareHeaders("x-hobo-kv-key", encoded),
						cloudflareAbortSignal(controller),
						body,
					);
					const request = new NativeRequest(
						`https://hobo-kv.internal/${operation}`,
						init,
					);
					const proxy = environment[binding.env];
					if (typeof proxy !== "object" || proxy === null)
						throw new Error("service unavailable");
					const fetch = getKvNative(proxy, "fetch");
					if (typeof fetch !== "function")
						throw new Error("service unavailable");
					const result = await awaitCloudflareNative<unknown>(
						() => {
							dispatched = true;
							return applyKvNative(fetch, proxy, [request]);
						},
						() => applyKvNative(abortController, controller, []),
						cloudflareDiscardResponse,
					);
					const response = result.value;
					if (!cloudflareProtectResponse(response))
						throw new Error("invalid service response");
					const status = cloudflareResponseStatus(response);
					if (
						status !== 204 &&
						!(operation === "get" && (status === 200 || status === 404))
					) {
						cloudflareDiscardResponse(response);
						throw new Error("service request failed");
					}
					if (operation === "get" && status === 204) {
						cloudflareDiscardResponse(response);
						throw new Error("invalid read response");
					}
					if (operation === "get" && status === 404)
						cloudflareDiscardResponse(response);
					return response;
				} catch {
					throw new CloudflareKvError(
						operation === "get"
							? "KV_READ_UNAVAILABLE"
							: dispatched
								? "KV_MUTATION_OUTCOME_UNKNOWN"
								: "KV_MUTATION_UNAVAILABLE",
						operation === "get"
							? "KV read failed"
							: dispatched
								? "KV mutation may have taken effect; reconcile before retry"
								: "KV mutation was not dispatched",
					);
				}
			};
			const get = async (key: string): Promise<Uint8Array | undefined> => {
				const response = await perform("get", key);
				if (cloudflareResponseStatus(response) === 404) return undefined;
				try {
					return cloudflareNonThenable(
						new NativeBytes(
							await readCloudflareKvBytes(cloudflareResponseBody(response)),
						),
					);
				} catch {
					throw new CloudflareKvError(
						"KV_READ_UNAVAILABLE",
						"KV read was incomplete or too large",
					);
				}
			};
			return Object.freeze({
				get,
				async exists(key: string) {
					return (await get(key)) !== undefined;
				},
				async set(entry: { readonly key: string; readonly value: Uint8Array }) {
					if (typeof entry !== "object" || entry === null)
						throw new CloudflareKvError(
							"KV_VALUE_INVALID",
							"entry must contain a key and bytes",
						);
					const key = ownDescriptor(entry, "key");
					const value = ownDescriptor(entry, "value");
					if (
						key === undefined ||
						!hasOwnDescriptor(key, "value") ||
						value === undefined ||
						!hasOwnDescriptor(value, "value") ||
						typeof key.value !== "string"
					)
						throw new CloudflareKvError(
							"KV_VALUE_INVALID",
							"entry must contain own key and bytes",
						);
					await perform("set", key.value, value.value);
				},
				async delete(key: string) {
					await perform("delete", key);
				},
			});
		},
	};
	return result;
}

export function cloudflareBindings(
	context?: CloudflareContextRef,
): CloudflareResources {
	// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- SAFETY: only the private contexts map is queried through the captured intrinsic.
	const result =
		context === undefined
			? undefined
			: (applyNative(getWeakMap, contexts, [context]) as
					| CloudflareResources
					| undefined);
	if (result === undefined)
		throw new Error("Cloudflare bindle context is unavailable");
	return result;
}

export function cloudflareKvConfiguration(declaration: PrimitiveDeclaration): {
	readonly mode: CloudflareKvMode;
	readonly grantEpoch: string;
	readonly namespaceEpoch: string;
	readonly allow: readonly string[];
} {
	const annotation = declaration.annotations[0];
	if (
		declaration.annotations.length !== 1 ||
		annotation === undefined ||
		annotation.provider !== "cloudflare" ||
		annotation.option !== "eventual-kv"
	)
		throw new Error(
			"KV runtime is unsupported: WASI store semantics and consistency are not bound; explicit eventual worker-js mode is required",
		);
	const config = Object.getOwnPropertyDescriptors(annotation.config);
	const mode = hasOwnDescriptor(config, "mode") ? config.mode : undefined;
	const epoch = hasOwnDescriptor(config, "grantEpoch")
		? config.grantEpoch
		: undefined;
	const namespace = hasOwnDescriptor(config, "namespaceEpoch")
		? config.namespaceEpoch
		: undefined;
	const consistency = hasOwnDescriptor(config, "consistency")
		? config.consistency
		: undefined;
	const runtime = hasOwnDescriptor(config, "runtime")
		? config.runtime
		: undefined;
	if (
		Object.keys(config).length !== 5 ||
		mode === undefined ||
		!hasOwnDescriptor(mode, "value") ||
		(mode.value !== "read-only" && mode.value !== "write-only") ||
		epoch === undefined ||
		!hasOwnDescriptor(epoch, "value") ||
		namespace === undefined ||
		!hasOwnDescriptor(namespace, "value") ||
		consistency === undefined ||
		!hasOwnDescriptor(consistency, "value") ||
		consistency.value !== "eventual" ||
		runtime === undefined ||
		!hasOwnDescriptor(runtime, "value") ||
		runtime.value !== "worker-js"
	)
		throw new Error(
			"KV runtime is unsupported: invalid eventual worker-js mode",
		);
	return cloudflareKvGrant(
		mode.value,
		epoch.value,
		namespace.value,
		declaration.declaredAllow,
	);
}

export function cloudflareR2Configuration(declaration: PrimitiveDeclaration) {
	const annotation = declaration.annotations[0];
	if (
		declaration.annotations.length !== 1 ||
		annotation === undefined ||
		annotation.provider !== "cloudflare" ||
		annotation.option !== "bounded-r2"
	)
		throw new Error(
			"bucket runtime is unsupported: blob metadata, events and presigned URLs are not fully bound; explicit bounded worker-js R2 mode is required",
		);
	const fields = Object.getOwnPropertyDescriptors(annotation.config);
	const grant = fields.grantEpoch;
	const bucket = fields.bucketEpoch;
	const runtime = fields.runtime;
	if (
		Object.getOwnPropertySymbols(annotation.config).length !== 0 ||
		Object.keys(fields).length !== 3 ||
		grant === undefined ||
		!("value" in grant) ||
		!grant.enumerable ||
		bucket === undefined ||
		!("value" in bucket) ||
		!bucket.enumerable ||
		runtime === undefined ||
		!("value" in runtime) ||
		!runtime.enumerable ||
		runtime.value !== "worker-js"
	)
		throw new Error(
			"bucket runtime is unsupported: invalid bounded R2 configuration",
		);
	return cloudflareR2Grant(
		declaration.declaredAllow,
		grant.value,
		bucket.value,
	);
}

export function cloudflareExternalEndpoints(declaration: PrimitiveDeclaration) {
	const annotation = declaration.annotations[0];
	if (
		declaration.kind !== "external" ||
		declaration.annotations.length !== 1 ||
		annotation?.provider !== "hobo" ||
		annotation.option !== "dependency" ||
		typeof annotation.config !== "object" ||
		annotation.config === null
	)
		throw new Error("external endpoint declaration is required");
	const fields = Object.getOwnPropertyDescriptors(annotation.config);
	if (
		Reflect.ownKeys(fields).some(
			(key) =>
				typeof key !== "string" ||
				!["runtime", "kind", "endpoints", "managedBy"].includes(key),
		) ||
		fields.runtime?.value !== "none" ||
		fields.kind?.value !== "external" ||
		!fields.runtime.enumerable ||
		!fields.kind.enumerable ||
		!fields.endpoints?.enumerable ||
		!("value" in fields.endpoints)
	)
		throw new Error(
			"external binding requires HTTPS endpoints without credentials, query or fragment",
		);
	if (fields.managedBy !== undefined) {
		const owner = fields.managedBy;
		if (
			!owner.enumerable ||
			!("value" in owner) ||
			typeof owner.value !== "object" ||
			owner.value === null
		)
			throw new Error("external ownership is invalid");
		const ownership = Object.getOwnPropertyDescriptors(owner.value);
		if (
			Reflect.ownKeys(ownership).length !== 2 ||
			!ownership.provider?.enumerable ||
			typeof ownership.provider.value !== "string" ||
			!name(ownership.provider.value) ||
			!ownership.via?.enumerable ||
			ownership.via.value !== "marketplace"
		)
			throw new Error("external ownership is invalid");
	}
	const values = fields.endpoints.value;
	if (typeof values !== "object" || values === null || Array.isArray(values))
		throw new Error("external endpoints are invalid");
	const descriptors = Object.getOwnPropertyDescriptors(values);
	const keys = Reflect.ownKeys(descriptors);
	if (
		keys.length < 1 ||
		keys.length > 16 ||
		keys.some((key) => typeof key !== "string")
	)
		throw new Error("one to sixteen external endpoints are required");
	const endpoints: Readonly<{ name: string; url: string }>[] = [];
	for (const key of keys.sort()) {
		if (typeof key !== "string" || !name(key))
			throw new Error("external endpoint is invalid");
		const field = descriptors[key];
		if (
			!field?.enumerable ||
			!("value" in field) ||
			typeof field.value !== "string" ||
			field.value.length > 2048
		)
			throw new Error("external endpoint is invalid");
		let url: URL;
		try {
			url = new URL(field.value);
		} catch {
			throw new Error("external endpoint is invalid");
		}
		if (
			url.protocol !== "https:" ||
			!url.hostname ||
			url.username ||
			url.password ||
			field.value.includes("?") ||
			field.value.includes("#")
		)
			throw new Error(
				"external binding requires HTTPS endpoints without credentials, query or fragment",
			);
		endpoints.push(Object.freeze({ name: key, url: field.value }));
	}
	return Object.freeze(endpoints);
}

function allowFor(declaration: PrimitiveDeclaration) {
	switch (declaration.kind) {
		case "flag":
			return { kind: "flagship", verbs: ["eval"] } as const;
		case "external":
			return {
				kind: "external",
				verbs: [],
				endpoints: cloudflareExternalEndpoints(declaration),
			} as const;
		case "bucket": {
			const grant = cloudflareR2Configuration(declaration);
			return {
				kind: "r2",
				verbs: grant.allow,
				grantEpoch: grant.grantEpoch,
				bucketEpoch: grant.bucketEpoch,
			} as const;
		}
		case "kv": {
			const grant = cloudflareKvConfiguration(declaration);
			return {
				kind: "kv",
				verbs: grant.allow,
				mode: grant.mode,
				grantEpoch: grant.grantEpoch,
				namespaceEpoch: grant.namespaceEpoch,
			} as const;
		}
		case "notify": {
			const annotation = declaration.annotations[0];
			const fields =
				annotation && Object.getOwnPropertyDescriptors(annotation.config);
			if (
				declaration.annotations.length !== 1 ||
				annotation?.provider !== "cloudflare" ||
				annotation.option !== "send-email" ||
				!fields ||
				Object.keys(fields).length !== 3 ||
				fields.runtime?.value !== "worker-js" ||
				fields.retries?.value !== "none"
			)
				throw new Error(
					"notification requires an explicit Cloudflare email target",
				);
			return {
				kind: "notification",
				verbs: ["send"],
				grant: cloudflareNotificationGrant(fields.grant?.value),
			} as const;
		}
		case "queue": {
			const annotation = declaration.annotations[0];
			const fields =
				annotation && Object.getOwnPropertyDescriptors(annotation.config);
			if (
				declaration.annotations.length !== 1 ||
				annotation?.provider !== "cloudflare" ||
				annotation.option !== "d1-durable-queue" ||
				!fields ||
				Object.keys(fields).length !== 2 ||
				fields.maxLogEvents?.value !== 512 ||
				fields.maxLogBytes?.value !== 262_144
			)
				throw new Error(
					"queue operation is unsupported: native queues lack idempotency and receipt semantics; explicit bounded D1 queue selection is required",
				);
			return { kind: "d1-queue", verbs: ["enqueue", "dequeue"] } as const;
		}
		case "data": {
			const annotation = declaration.annotations[0];
			const fields =
				annotation && Object.getOwnPropertyDescriptors(annotation.config);
			if (
				declaration.annotations.length !== 1 ||
				annotation?.provider !== "cloudflare" ||
				annotation.option !== "d1-document" ||
				!fields ||
				Object.keys(fields).length !== 1 ||
				fields.profile?.value !== "data.document/v1"
			)
				throw new Error(
					"data operation requires an explicit D1 document target",
				);
			return { kind: "d1-document", verbs: ["read", "write"] } as const;
		}
		case "topic": {
			const annotation = declaration.annotations[0];
			const fields =
				annotation && Object.getOwnPropertyDescriptors(annotation.config);
			const topics = fields?.topics?.value;
			if (
				declaration.annotations.length !== 1 ||
				annotation?.provider !== "cloudflare" ||
				annotation.option !== "d1-durable-topic-bus" ||
				!fields ||
				Object.keys(fields).length !== 3 ||
				fields.consistency?.value !== "primary" ||
				fields.maxSnapshotBytes?.value !== 262_144 ||
				!Array.isArray(topics) ||
				topics.length < 2 ||
				topics.length > 256 ||
				Reflect.ownKeys(topics).length !== topics.length + 1
			)
				throw new Error("topic operation requires an explicit D1 topic bus");
			const captured: string[] = [];
			for (let index = 0; index < topics.length; index++) {
				const item = Object.getOwnPropertyDescriptor(topics, String(index));
				if (
					!item ||
					!("value" in item) ||
					!item.enumerable ||
					typeof item.value !== "string" ||
					!name(item.value) ||
					(index > 0 &&
						compareCodeUnits(captured[index - 1] ?? "", item.value) >= 0)
				)
					throw new Error("topic bus membership is invalid");
				captured.push(item.value);
			}
			if (!captured.includes(declaration.name))
				throw new Error("topic bus membership is invalid");
			return {
				kind: "d1-topic",
				verbs: ["publish", "subscribe"],
				topics: Object.freeze(captured),
			} as const;
		}
		case "api":
		case "service":
		case "ui":
		case "web":
			return { kind: "service", verbs: [] } as const;
		default:
			throw new Error(
				`Cloudflare dependency kind is unsupported: ${declaration.kind}`,
			);
	}
}

export function cloudflareDependencyBindings(
	declarations: Readonly<Record<string, PrimitiveDeclaration>>,
): readonly CloudflareBindingDescriptor[] {
	const names = Object.keys(declarations).sort();
	if (names.length > 256)
		throw new Error("HTTP dependencies exceed the resource limit");
	const bindings = names.map(
		(resourceName, index): CloudflareBindingDescriptor => {
			const dependency = Object.hasOwn(declarations, resourceName)
				? declarations[resourceName]
				: undefined;
			if (
				dependency === undefined ||
				!name(resourceName) ||
				dependency.name !== resourceName ||
				dependency.stableId !== `${dependency.kind}:${resourceName}`
			)
				throw new Error("HTTP dependency is invalid");
			const support = allowFor(dependency);
			if (
				dependency.declaredAllow.length > 256 ||
				new Set(dependency.declaredAllow).size !==
					dependency.declaredAllow.length ||
				dependency.declaredAllow.some(
					(verb) => !support.verbs.some((value) => value === verb),
				)
			)
				throw new Error(`${dependency.kind} operation is unsupported`);
			const base = { name: resourceName, env: `HOBO_RESOURCE_${index}` };
			return support.kind === "flagship"
				? Object.freeze({
						...base,
						kind: "flagship",
						allow: Object.freeze([...dependency.declaredAllow]),
					})
				: support.kind === "notification"
					? Object.freeze({
							...base,
							env: cloudflareNotificationBindingName(resourceName),
							kind: "notification",
							grant: support.grant,
							allow: Object.freeze([...dependency.declaredAllow]),
						})
					: support.kind === "external"
						? Object.freeze({
								...base,
								kind: "external",
								allow: Object.freeze([]),
								endpoints: support.endpoints,
							})
						: support.kind === "d1-document"
							? Object.freeze({
									...base,
									kind: "d1-document",
									allow: Object.freeze([...dependency.declaredAllow]),
								})
							: support.kind === "d1-topic"
								? Object.freeze({
										...base,
										env: `HOBO_RESOURCE_${names.indexOf(support.topics[0] ?? "")}`,
										kind: "d1-topic",
										topics: support.topics,
										allow: Object.freeze([...dependency.declaredAllow]),
									})
								: support.kind === "d1-queue"
									? Object.freeze({
											...base,
											kind: "d1-queue",
											allow: Object.freeze([...dependency.declaredAllow]),
										})
									: support.kind === "r2"
										? Object.freeze({
												...base,
												kind: "r2",
												allow: support.verbs,
												grantEpoch: support.grantEpoch,
												bucketEpoch: support.bucketEpoch,
											})
										: support.kind === "kv"
											? Object.freeze({
													...base,
													kind: "kv",
													allow: support.verbs,
													mode: support.mode,
													grantEpoch: support.grantEpoch,
													namespaceEpoch: support.namespaceEpoch,
												})
											: Object.freeze({
													...base,
													kind: "service",
													allow: Object.freeze(["fetch"]),
												});
		},
	);
	for (const binding of bindings) {
		if (binding.kind !== "d1-topic") continue;
		for (const member of binding.topics) {
			const matched = bindings.find((candidate) => candidate.name === member);
			if (
				matched?.kind !== "d1-topic" ||
				JSON.stringify(matched.topics) !== JSON.stringify(binding.topics)
			)
				throw new Error(
					"all topic bus members must be declared as dependencies",
				);
		}
	}
	return Object.freeze(bindings);
}

export function validateCloudflareHttpAnnotations(
	declaration: PrimitiveDeclaration,
): void {
	if (declaration.annotations.length > 1)
		throw new Error("multiple HTTP annotations are unsupported");
	for (const annotation of declaration.annotations) {
		if (
			annotation.provider !== "hobo" ||
			annotation.option !== "session-replay" ||
			!("enabled" in annotation.config) ||
			annotation.config.enabled !== false ||
			Object.keys(annotation.config).some(
				(key) => !["enabled", "defaultSupply", "sampleRate"].includes(key),
			)
		)
			throw new Error("enabled session replay or annotation is unsupported");
	}
}

export function bindleCloudflareWorker<Requirements>(
	bindle: BindleForAlchemy<CloudflareBindleEntrypoint, Requirements>,
	resourceName: string,
	queueHost?: CloudflareWorkerHost,
): CloudflareWorker {
	const declaration = Object.hasOwn(bindle.resources, resourceName)
		? bindle.resources[resourceName]
		: undefined;
	const entrypoint = bindle.entrypoint(resourceName);
	if (
		!name(bindle.name) ||
		declaration === undefined ||
		declaration.name !== resourceName ||
		!["web", "api", "service", "ui"].includes(declaration.kind) ||
		typeof entrypoint !== "function"
	)
		throw new Error("an HTTP bindle entrypoint is required");
	if (declaration.kind === "ui" && declaration.declaredAllow.length > 0)
		throw new Error("UI render and drive operations are unsupported");
	if (
		bindle.connectors !== undefined &&
		Object.keys(bindle.connectors).length > 0
	)
		throw new Error("connector bindings are unsupported");
	validateCloudflareHttpAnnotations(declaration);
	const edges = bindle.edges
		.filter((edge) => edge.from === resourceName)
		.sort((a, b) => compareCodeUnits(a.to, b.to));
	if (
		edges.length > 256 ||
		new Set(edges.map((edge) => edge.to)).size !== edges.length
	)
		throw new Error("HTTP dependencies must be bounded and unique");
	const dependencies: Record<string, PrimitiveDeclaration> =
		Object.create(null);
	for (const edge of edges) {
		const dependency = Object.hasOwn(bindle.resources, edge.to)
			? bindle.resources[edge.to]
			: undefined;
		if (dependency === undefined || dependency.name !== edge.to)
			throw new Error("HTTP dependency is missing");
		dependencies[edge.to] = dependency;
	}
	const bindings = cloudflareDependencyBindings(dependencies);
	if (
		bindings.some((binding) => binding.kind === "flagship") &&
		(queueHost === undefined || typeof queueHost.createFlagScope !== "function")
	)
		throw new Error("Flagship dependencies require an explicit flag host");
	if (
		bindings.some((binding) => binding.kind === "notification") &&
		(queueHost === undefined ||
			typeof queueHost.verifyNotification !== "function")
	)
		throw new Error("email dependencies require an explicit notification host");
	if (
		bindings.some((binding) => binding.kind === "d1-queue") &&
		(queueHost === undefined ||
			typeof queueHost.createQueueScope !== "function")
	)
		throw new Error("D1 queue dependencies require an explicit queue host");
	if (
		bindings.some((binding) => binding.kind === "d1-topic") &&
		(queueHost === undefined ||
			typeof queueHost.createTopicScope !== "function")
	)
		throw new Error("D1 topic dependencies require an explicit topic host");
	if (
		bindings.some((binding) => binding.kind === "d1-document") &&
		(queueHost === undefined ||
			typeof queueHost.createDocumentScope !== "function")
	)
		throw new Error(
			"D1 document dependencies require an explicit document host",
		);
	const kinds = edges.map((edge) => bindle.resources[edge.to]?.kind).sort();
	const declared = [...declaration.dependsOn].sort();
	if (
		kinds.length !== declared.length ||
		kinds.some((value, index) => value !== declared[index])
	)
		throw new Error("HTTP dependency graph is incomplete");
	const description: CloudflareWorkerDescription = Object.freeze({
		bindleName: bindle.name,
		resourceName,
		entrypoint,
		bindings: Object.freeze(bindings),
	});
	const worker: CloudflareWorker = {
		async fetch(request, environment) {
			const scope = {
				active: true,
				scopes: [] as { revoke(): void }[],
			};
			try {
				const context: CloudflareBindleContext = Object.freeze({
					connector() {
						throw new Error("connector bindings are unsupported");
					},
				});
				applyNative(setWeakMap, contexts, [
					context,
					resources(
						bindings,
						environment,
						description.bindleName,
						description.resourceName,
						queueHost,
						scope,
					),
				]);
				const result = entrypoint(context);
				let output: unknown;
				if (typeof result === "function")
					output = applyNative(result, undefined, [request]);
				else if (typeof result === "object" && result !== null) {
					if (
						observeCloudflareNativePromise(
							result,
							() => {},
							() => {},
						)
					)
						throw new Error("bindle entrypoint did not return an HTTP handler");
					let current: object | null = result;
					let found = false;
					for (
						let depth = 0;
						current !== null && current !== objectPrototype && depth < 32;
						depth++
					) {
						const field = handlerDescriptor(current, "fetch");
						if (field !== undefined) {
							if (
								!handlerHasOwn(field, "value") ||
								typeof field.value !== "function"
							)
								throw new Error(
									"bindle entrypoint did not return an HTTP handler",
								);
							output = applyNative(field.value, result, [request]);
							found = true;
							break;
						}
						current = handlerPrototype(current);
					}
					if (!found)
						throw new Error("bindle entrypoint did not return an HTTP handler");
				} else
					throw new Error("bindle entrypoint did not return an HTTP handler");
				if (cloudflareProtectResponse(output)) return output;
				const pending = createBoundaryDeferred<unknown>();
				if (
					!observeCloudflareNativePromise(
						output,
						(value) => pending.resolve(value),
						(reason) => pending.reject(reason),
					)
				)
					throw new Error("bindle handler result could not be observed");
				const response = (await pending.promise).value;
				if (!cloudflareProtectResponse(response))
					throw new Error("bindle handler returned an invalid response");
				return response;
			} finally {
				revokeQueueRequest(scope);
			}
		},
	};
	applyNative(setWeakMap, workers, [worker, description]);
	return Object.freeze(worker);
}

export function inspectCloudflareWorker(
	value: CloudflareWorker,
): CloudflareWorkerDescription | undefined {
	// oxlint-disable-next-line anti-slop/require-safety-comment-for-type-assertion -- SAFETY: only the private workers map is queried through the captured intrinsic.
	return applyNative(getWeakMap, workers, [value]) as
		| CloudflareWorkerDescription
		| undefined;
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-unsafe-dictionary-type, anti-slop/no-runtime-typeof, anti-slop/no-reflect-get, anti-slop/no-reflect-apply */
