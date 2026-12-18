import { Buffer } from "node:buffer";
import { types } from "node:util";
import type { DurableQueue } from "@hobo/core";
import { revokeAsyncComponentHost } from "./bindle-async-component.js";
import {
	type BindleQueueGrant,
	type BindleQueueGraph,
	compileBindleQueueGrants,
} from "./bindle-resource-grants.js";
import {
	createDurableQueueWitHost,
	type DurableQueueHostOptions,
	type DurableQueueWitHost,
} from "./durable-queue-host.js";
import { createRemoteDurableQueueWitHost } from "./remote-durable-queue-host.js";

export {
	type BindleQueueGrant,
	type BindleQueueGraph,
	type BindleQueueOperation,
	compileBindleQueueGrants,
} from "./bindle-resource-grants.js";

export interface BindleQueueBinding {
	readonly resourceName: string;
	readonly port: DurableQueue;
	readonly limits: unknown;
	readonly maxInFlight: number;
	readonly timeoutMs: number;
}
export interface BindleQueueClaim {
	readonly bindleName: string;
	readonly applicationName: string;
	readonly grant: BindleQueueGrant;
	readonly port: DurableQueue;
	readonly request: Parameters<DurableQueueHostOptions["authorize"]>[0];
}
export interface BindleRemoteQueueBinding
	extends Omit<BindleQueueBinding, "port"> {
	readonly port: DurableQueueWitHost;
}
export interface BindleRemoteQueueClaim extends Omit<BindleQueueClaim, "port"> {
	readonly port: DurableQueueWitHost;
}

const apply = Reflect.apply;
const define = Object.defineProperty;
const freeze = Object.freeze;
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
export function createBindleQueueWitHost(
	graph: BindleQueueGraph,
	bindings: readonly BindleQueueBinding[],
	options: {
		readonly now: () => number;
		readonly verify: (claim: BindleQueueClaim) => boolean | Promise<boolean>;
	},
): {
	readonly grants: readonly BindleQueueGrant[];
	readonly queue: (name: string) => DurableQueueWitHost;
	readonly revoke: () => void;
} {
	return createQueueHosts(graph, bindings, options, createDurableQueueWitHost);
}

export function createBindleRemoteQueueWitHost(
	graph: BindleQueueGraph,
	bindings: readonly BindleRemoteQueueBinding[],
	options: {
		readonly now: () => number;
		readonly verify: (
			claim: BindleRemoteQueueClaim,
		) => boolean | Promise<boolean>;
	},
): {
	readonly grants: readonly BindleQueueGrant[];
	readonly queue: (name: string) => DurableQueueWitHost;
	readonly revoke: () => void;
} {
	return createQueueHosts(
		graph,
		bindings,
		options,
		createRemoteDurableQueueWitHost,
	);
}

function createQueueHosts<Port extends DurableQueue | DurableQueueWitHost>(
	graph: BindleQueueGraph,
	bindings: readonly {
		readonly resourceName: string;
		readonly port: Port;
		readonly limits: unknown;
		readonly maxInFlight: number;
		readonly timeoutMs: number;
	}[],
	options: {
		readonly now: () => number;
		readonly verify: (claim: {
			readonly bindleName: string;
			readonly applicationName: string;
			readonly grant: BindleQueueGrant;
			readonly port: Port;
			readonly request: Parameters<DurableQueueHostOptions["authorize"]>[0];
		}) => boolean | Promise<boolean>;
	},
	create: (port: Port, options: DurableQueueHostOptions) => DurableQueueWitHost,
): {
	readonly grants: readonly BindleQueueGrant[];
	readonly queue: (name: string) => DurableQueueWitHost;
	readonly revoke: () => void;
} {
	const grants = compileBindleQueueGrants(graph);
	const root = record(graph);
	const bindleName = name(field(root, "bindleName"));
	const applicationName = name(field(root, "applicationName"));
	const config = record(options);
	const now = field(config, "now");
	const verify = field(config, "verify");
	if (
		typeof now !== "function" ||
		isProxy(now) ||
		typeof verify !== "function" ||
		isProxy(verify)
	)
		return invalid();
	const entries = list(bindings, 256);
	if (entries.length !== grants.length) return invalid();
	const byName: { name: string; queue: DurableQueueWitHost }[] = [];
	const ports: Port[] = [];
	let active = true;
	for (let index = 0; index < entries.length; index++) {
		const binding = record(entries[index]);
		const resourceName = name(field(binding, "resourceName"));
		let grant: BindleQueueGrant | undefined;
		for (let i = 0; i < grants.length; i++)
			if (grants[i]?.resourceName === resourceName) grant = grants[i];
		let duplicate = false;
		for (let i = 0; i < byName.length; i++)
			if (byName[i]?.name === resourceName) duplicate = true;
		const port = field(binding, "port");
		if (
			!grant ||
			duplicate ||
			typeof port !== "object" ||
			port === null ||
			isProxy(port) ||
			contains(ports, port as Port)
		)
			return invalid();
		append(ports, port as Port);
		const queue = create(port as Port, {
			limits: field(binding, "limits"),
			maxInFlight: field(binding, "maxInFlight") as number,
			timeoutMs: field(binding, "timeoutMs") as number,
			now: now as () => number,
			authorize: async (request) => {
				const required = request.method === "enqueue" ? "enqueue" : "dequeue";
				if (
					!active ||
					(request.method !== "limits" && !contains(grant.allow, required))
				)
					return false;
				try {
					const permitted = await verify(
						freeze({
							bindleName,
							applicationName,
							grant,
							port: port as Port,
							request,
						}),
					);
					return active && permitted === true;
				} catch {
					return false;
				}
			},
		});
		append(byName, { name: resourceName, queue });
	}
	return freeze({
		grants,
		queue(resourceName: string) {
			for (let i = 0; i < byName.length; i++) {
				const entry = byName[i];
				if (entry?.name === resourceName) return entry.queue;
			}
			return invalid();
		},
		revoke() {
			active = false;
			for (let index = 0; index < byName.length; index++) {
				const entry = byName[index];
				if (entry) revokeAsyncComponentHost(entry.queue);
			}
		},
	});
}

/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type, anti-slop/no-object-parameters, anti-slop/no-unknown-returns, anti-slop/no-reflect-apply */
