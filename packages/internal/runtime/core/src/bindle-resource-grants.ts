import { Buffer } from "node:buffer";
import { types } from "node:util";

export type BindleFlagOperation = "eval" | "change";
export interface BindleFlagGrant {
	readonly resourceName: string;
	readonly allow: readonly BindleFlagOperation[];
}
export type BindleQueueOperation = "enqueue" | "dequeue";
export interface BindleQueueGrant {
	readonly resourceName: string;
	readonly allow: readonly BindleQueueOperation[];
}
export interface BindleScheduleGrant {
	readonly resourceName: string;
	readonly allow: readonly never[];
}
export type BindleJobOperation = "submit";
export interface BindleJobGrant {
	readonly resourceName: string;
	readonly allow: readonly BindleJobOperation[];
}
export type BindleKvOperation = "get" | "set" | "delete";
export interface BindleKvGrant {
	readonly resourceName: string;
	readonly allow: readonly BindleKvOperation[];
}
export type BindleBucketOperation = "read" | "write" | "delete";
export interface BindleBucketGrant {
	readonly resourceName: string;
	readonly allow: readonly BindleBucketOperation[];
}
export type BindleWebSocketOperation =
	| "accept"
	| "connect"
	| "close"
	| "send"
	| "broadcast"
	| "subscribe";
export interface BindleWebSocketGrant {
	readonly resourceName: string;
	readonly allow: readonly BindleWebSocketOperation[];
}
export interface BindleResourceGraph {
	readonly bindleName: string;
	readonly applicationName: string;
	readonly resources: Readonly<
		Record<
			string,
			{
				readonly kind: string;
				readonly name: string;
				readonly declaredAllow: readonly string[];
				readonly dependsOn: readonly string[];
			}
		>
	>;
	readonly edges: readonly { readonly from: string; readonly to: string }[];
}
export type BindleQueueGraph = BindleResourceGraph;
export interface BindleWebSocketDefinition {
	readonly name: string;
	readonly resources: BindleResourceGraph["resources"];
	readonly edges: BindleResourceGraph["edges"];
}

const apply = Reflect.apply;
const define = Object.defineProperty;
const freeze = Object.freeze;
const sort = Array.prototype.sort;
const startsWith = String.prototype.startsWith;
const regexTest = RegExp.prototype.test;
const byteLength = Buffer.byteLength;
const isArray = Array.isArray;
const isProxy = types.isProxy;
const getPrototype = Object.getPrototypeOf;
const ownKeys = Reflect.ownKeys;
const descriptor = Object.getOwnPropertyDescriptor;
const hasOwn = Object.hasOwn;
const arrayPrototype = Array.prototype;
const objectPrototype = Object.prototype;
const NativeString = String;
function append<T>(items: T[], value: T): void {
	const property: PropertyDescriptor = {
		value,
		enumerable: true,
		writable: true,
		configurable: true,
	};
	define(items, NativeString(items.length), property);
}
function contains<T>(items: readonly T[], value: T): boolean {
	for (let index = 0; index < items.length; index++)
		if (items[index] === value) return true;
	return false;
}
function invalid(): never {
	throw new TypeError("bindle_queue.invalid_binding");
}

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/no-object-parameters, anti-slop/no-unknown-returns, anti-slop/no-reflect-apply */
function record(value: unknown): Record<string, unknown> {
	if (
		typeof value !== "object" ||
		value === null ||
		isProxy(value) ||
		isArray(value)
	)
		return invalid();
	const prototype = getPrototype(value);
	if (prototype !== objectPrototype && prototype !== null) return invalid();
	return value as Record<string, unknown>;
}
function field(value: object, key: string): unknown {
	const item = descriptor(value, key);
	if (!item || !hasOwn(item, "value") || !item.enumerable) return invalid();
	return item.value;
}
function name(value: unknown): string {
	if (
		typeof value !== "string" ||
		value.length === 0 ||
		value.length > 128 ||
		apply(regexTest, /[\p{Cc}\uD800-\uDFFF]/u, [value]) ||
		byteLength(value, "utf8") > 128
	)
		return invalid();
	return value;
}
function list(value: unknown, maximum: number): readonly unknown[] {
	if (
		!isArray(value) ||
		isProxy(value) ||
		getPrototype(value) !== arrayPrototype ||
		value.length > maximum ||
		ownKeys(value).length !== value.length + 1
	)
		return invalid();
	const result: unknown[] = [];
	for (let i = 0; i < value.length; i++)
		append(result, field(value, NativeString(i)));
	return result;
}
function names(value: unknown): readonly string[] {
	const source = list(value, 256);
	const result: string[] = [];
	for (let i = 0; i < source.length; i++) append(result, name(source[i]));
	return result;
}

export function compileBindleFlagGrants(
	graph: BindleResourceGraph,
): readonly BindleFlagGrant[] {
	try {
		return compileBindleResourceGrants(
			graph,
			"flag",
			(operation): operation is BindleFlagOperation =>
				operation === "eval" || operation === "change",
		);
	} catch {
		throw new TypeError("bindle_flag.invalid_binding");
	}
}

export function compileBindleQueueGrants(
	graph: BindleQueueGraph,
): readonly BindleQueueGrant[] {
	return compileBindleResourceGrants(
		graph,
		"queue",
		(operation): operation is BindleQueueOperation =>
			operation === "enqueue" || operation === "dequeue",
	);
}

export function compileBindleScheduleGrants(
	graph: BindleResourceGraph,
): readonly BindleScheduleGrant[] {
	try {
		return compileBindleResourceGrants(
			graph,
			"schedule",
			(_operation): _operation is never => false,
			true,
		);
	} catch {
		throw new TypeError("bindle_schedule.invalid_binding");
	}
}

export function compileBindleJobGrants(
	graph: BindleResourceGraph,
): readonly BindleJobGrant[] {
	try {
		return compileBindleResourceGrants(
			graph,
			"job",
			(operation): operation is BindleJobOperation => operation === "submit",
		);
	} catch {
		throw new TypeError("bindle_job.invalid_binding");
	}
}

export function compileBindleKvGrants(
	graph: BindleResourceGraph,
): readonly BindleKvGrant[] {
	try {
		return compileBindleResourceGrants(
			graph,
			"kv",
			(operation): operation is BindleKvOperation =>
				operation === "get" || operation === "set" || operation === "delete",
		);
	} catch {
		throw new TypeError("bindle_kv.invalid_binding");
	}
}

export function compileBindleBucketGrants(
	graph: BindleResourceGraph,
): readonly BindleBucketGrant[] {
	try {
		return compileBindleResourceGrants(
			graph,
			"bucket",
			(operation): operation is BindleBucketOperation =>
				operation === "read" || operation === "write" || operation === "delete",
		);
	} catch {
		throw new TypeError("bindle_bucket.invalid_binding");
	}
}

export function compileBindleWebSocketGrant(
	graph: BindleResourceGraph,
): BindleWebSocketGrant {
	try {
		const root = record(graph);
		name(field(root, "bindleName"));
		const applicationName = name(field(root, "applicationName"));
		const resources = record(field(root, "resources"));
		const keys = ownKeys(resources);
		if (keys.length > 256) return invalid();
		for (let i = 0; i < keys.length; i++) {
			const key = keys[i];
			if (typeof key !== "string") return invalid();
			name(key);
			const resource = record(field(resources, key));
			if (field(resource, "name") !== key) return invalid();
			name(field(resource, "kind"));
			names(field(resource, "declaredAllow"));
			names(field(resource, "dependsOn"));
		}
		const edges = list(field(root, "edges"), 1024);
		for (let i = 0; i < edges.length; i++) {
			const edge = record(edges[i]);
			name(field(edge, "from"));
			name(field(edge, "to"));
		}
		const application = record(field(resources, applicationName));
		if (field(application, "kind") !== "websocket") return invalid();
		const operations = names(field(application, "declaredAllow"));
		const allow: BindleWebSocketOperation[] = [];
		for (let i = 0; i < operations.length; i++) {
			const operation = operations[i];
			if (
				operation !== "accept" &&
				operation !== "connect" &&
				operation !== "close" &&
				operation !== "send" &&
				operation !== "broadcast" &&
				operation !== "subscribe"
			)
				return invalid();
			if (contains(allow, operation)) return invalid();
			append(allow, operation);
		}
		return freeze({ resourceName: applicationName, allow: freeze(allow) });
	} catch {
		throw new TypeError("bindle_websocket.invalid_binding");
	}
}

export function compileBindleWebSocketDefinitionGrant(
	definition: BindleWebSocketDefinition,
	applicationName: string,
): BindleWebSocketGrant {
	try {
		const input = record(definition);
		return compileBindleWebSocketGrant({
			bindleName: name(field(input, "name")),
			applicationName: name(applicationName),
			resources: field(input, "resources") as BindleResourceGraph["resources"],
			edges: field(input, "edges") as BindleResourceGraph["edges"],
		});
	} catch {
		throw new TypeError("bindle_websocket.invalid_binding");
	}
}

export function compileBindleResourceGrants<Operation extends string>(
	graph: BindleResourceGraph,
	kind: string,
	isOperation: (operation: string) => operation is Operation,
	allowEmpty = false,
): readonly {
	readonly resourceName: string;
	readonly allow: readonly Operation[];
}[] {
	const root = record(graph);
	name(field(root, "bindleName"));
	const applicationName = name(field(root, "applicationName"));
	const resources = record(field(root, "resources"));
	const keys = ownKeys(resources);
	if (keys.length > 256) return invalid();
	const captured: {
		name: string;
		kind: string;
		allow: readonly string[];
		dependsOn: readonly string[];
	}[] = [];
	for (let i = 0; i < keys.length; i++) {
		const key = keys[i];
		if (typeof key !== "string") return invalid();
		name(key);
		const resource = record(field(resources, key));
		if (field(resource, "name") !== key) return invalid();
		const kind = name(field(resource, "kind"));
		const allow = names(field(resource, "declaredAllow"));
		const dependsOn = names(field(resource, "dependsOn"));
		for (let j = 0; j < allow.length; j++)
			for (let k = 0; k < j; k++) if (allow[j] === allow[k]) return invalid();
		append(captured, { name: key, kind, allow, dependsOn });
	}
	const get = (key: string) => {
		for (let i = 0; i < captured.length; i++)
			if (captured[i]?.name === key) return captured[i];
		return undefined;
	};
	const application = get(applicationName);
	if (!application || application.kind === kind) return invalid();
	const selected: string[] = [];
	const edges = list(field(root, "edges"), 1024);
	for (let i = 0; i < edges.length; i++) {
		const edge = record(edges[i]);
		const from = name(field(edge, "from"));
		const to = name(field(edge, "to"));
		if (from !== applicationName) continue;
		const target = get(to);
		if (!target && apply(startsWith, to, ["connector:"])) continue;
		if (!target) return invalid();
		if (target.kind === kind) {
			if (contains(selected, to)) return invalid();
			append(selected, to);
		}
	}
	let declaredResources = 0;
	for (let i = 0; i < application.dependsOn.length; i++)
		if (application.dependsOn[i] === kind) declaredResources++;
	if (declaredResources !== selected.length) return invalid();
	apply(sort, selected, []);
	const grants: { resourceName: string; allow: readonly Operation[] }[] = [];
	for (let i = 0; i < selected.length; i++) {
		const resourceName = selected[i];
		if (resourceName === undefined) return invalid();
		const resource = get(resourceName);
		if (!resource) return invalid();
		if (
			resource.dependsOn.length !== 0 ||
			(!allowEmpty && resource.allow.length === 0)
		)
			return invalid();
		const allow: Operation[] = [];
		for (let j = 0; j < resource.allow.length; j++) {
			const op = resource.allow[j];
			if (op === undefined || !isOperation(op)) return invalid();
			append(allow, op);
		}
		append(grants, freeze({ resourceName, allow: freeze(allow) }));
	}
	return freeze(grants);
}

/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/no-object-parameters, anti-slop/no-unknown-returns, anti-slop/no-reflect-apply */
