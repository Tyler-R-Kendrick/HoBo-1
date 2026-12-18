/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof */
import { Buffer } from "node:buffer";
import { types } from "node:util";
import type * as Wit from "@hobo/runtime-wit/keyvalue";
import {
	type AsyncComponentLifecycle,
	registerAsyncComponentHost,
	startAsyncComponent,
} from "./bindle-async-component.js";
import {
	type BindleKvGrant,
	type BindleKvOperation,
	type BindleResourceGraph,
	compileBindleKvGrants,
} from "./bindle-kv-grants.js";
import { synchronousResult } from "./synchronous-result.js";

export type KvOutcome<T> =
	| { readonly status: "ok"; readonly value: T }
	| {
			readonly status: "denied";
			readonly code:
				| "invalid-argument"
				| "forbidden"
				| "capacity-exhausted"
				| "unavailable";
	  }
	| {
			readonly status: "unknown";
			readonly operation?: Readonly<{ requestId: string; fingerprint: string }>;
	  };
export interface AsyncKvPort {
	readonly get: (key: string) => Promise<KvOutcome<Uint8Array | undefined>>;
	readonly set: (
		key: string,
		value: Uint8Array,
	) => Promise<KvOutcome<undefined>>;
	readonly delete: (key: string) => Promise<KvOutcome<undefined>>;
}
export type AsyncKvWitHost = Pick<typeof Wit, "get" | "set" | "delete">;
export const BINDLE_KV_WIT_INTERFACE = "hobo:keyvalue/store@0.1.0";
const kvAlias = "hobo:keyvalue/store";
export type BindleKvAsyncImports = Readonly<{
	readonly [BINDLE_KV_WIT_INTERFACE]: AsyncKvWitHost;
	readonly [kvAlias]: AsyncKvWitHost;
}>;
export interface BindleKvAsyncComponent<T> {
	readonly digest: string;
	readonly imports: readonly string[];
	readonly instantiate: (imports: BindleKvAsyncImports) => T | Promise<T>;
}
export interface BindleKvClaim {
	readonly bindleName: string;
	readonly applicationName: string;
	readonly grant: BindleKvGrant;
	readonly port: AsyncKvPort | AsyncKvWitHost;
	readonly operation: BindleKvOperation;
	readonly key: string;
	readonly phase: "dispatch" | "disclose";
}

const apply = Reflect.apply;
const then = Promise.prototype.then;
const setTimer = setTimeout;
const clearTimer = clearTimeout;
const getDescriptor = Object.getOwnPropertyDescriptor;
const getPrototype = Object.getPrototypeOf;
const hasOwn = Object.hasOwn;
const NativePromise = Promise;
const promisePrototype = Promise.prototype;
const promiseSpecies = getDescriptor(NativePromise, Symbol.species)?.get;
const typedArray = Object.getPrototypeOf(Uint8Array.prototype);
const byteLength = getDescriptor(typedArray, "byteLength")?.get;
const buffer = getDescriptor(typedArray, "buffer")?.get;
const setBytes = typedArray.set;
const monotonicNow = performance.now.bind(performance);
const NativeUint8Array = Uint8Array;
const deny = (
	code: "invalid-argument" | "forbidden" | "capacity-exhausted" | "unavailable",
): KvOutcome<never> => Object.freeze({ status: "denied", code });
const unknown = (
	operation?: Readonly<{ requestId: string; fingerprint: string }>,
): KvOutcome<never> =>
	operation === undefined
		? Object.freeze({ status: "unknown" })
		: Object.freeze({ status: "unknown", operation });

function own(value: unknown, key: string): unknown {
	if (typeof value !== "object" || value === null || types.isProxy(value))
		return undefined;
	const field = getDescriptor(value, key);
	return field && hasOwn(field, "value") && field.enumerable
		? field.value
		: undefined;
}
function observablePromise(value: unknown): value is Promise<unknown> {
	if (!types.isPromise(value) || types.isProxy(value)) return false;
	try {
		const constructorField = getDescriptor(promisePrototype, "constructor");
		const species = getDescriptor(NativePromise, Symbol.species);
		return (
			getPrototype(value) === promisePrototype &&
			getDescriptor(value, "constructor") === undefined &&
			constructorField !== undefined &&
			hasOwn(constructorField, "value") &&
			constructorField.value === NativePromise &&
			species !== undefined &&
			hasOwn(species, "get") &&
			promiseSpecies !== undefined &&
			species.get === promiseSpecies
		);
	} catch {
		return false;
	}
}
function copyBytes(value: unknown): Uint8Array | undefined {
	try {
		if (
			!types.isUint8Array(value) ||
			types.isProxy(value) ||
			!byteLength ||
			!buffer
		)
			return undefined;
		const size = apply(byteLength, value, []);
		if (
			!Number.isSafeInteger(size) ||
			size > 1_048_576 ||
			types.isSharedArrayBuffer(apply(buffer, value, []))
		)
			return undefined;
		const result = new NativeUint8Array(size);
		apply(setBytes, result, [value]);
		return result;
	} catch {
		return undefined;
	}
}
function hasOperation(
	grant: BindleKvGrant,
	operation: BindleKvOperation,
): boolean {
	for (let i = 0; i < grant.allow.length; i++)
		if (grant.allow[i] === operation) return true;
	return false;
}

export function createBindleKvScope(
	graph: BindleResourceGraph,
	resourceName: string,
	port: AsyncKvPort,
	options: {
		readonly maxInFlight: number;
		readonly timeoutMs: number;
		readonly verify: (claim: BindleKvClaim) => boolean;
	},
): BindleKvScope {
	return createKvScope(graph, resourceName, port, options, false);
}

export function createBindleKvScopeFromWit(
	graph: BindleResourceGraph,
	resourceName: string,
	port: AsyncKvWitHost,
	options: {
		readonly maxInFlight: number;
		readonly timeoutMs: number;
		readonly verify: (claim: BindleKvClaim) => boolean;
	},
): BindleKvScope {
	return createKvScope(graph, resourceName, port, options, true);
}

export interface BindleKvScope {
	readonly grant: BindleKvGrant;
	readonly store: AsyncKvPort;
	readonly wit: AsyncKvWitHost;
	readonly revoke: () => void;
}

function createKvScope(
	graph: BindleResourceGraph,
	resourceName: string,
	port: AsyncKvPort | AsyncKvWitHost,
	options: {
		readonly maxInFlight: number;
		readonly timeoutMs: number;
		readonly verify: (claim: BindleKvClaim) => boolean;
	},
	witPort: boolean,
): {
	readonly grant: BindleKvGrant;
	readonly store: AsyncKvPort;
	readonly wit: AsyncKvWitHost;
	readonly revoke: () => void;
} {
	const grants = compileBindleKvGrants(graph);
	let grant: BindleKvGrant | undefined;
	for (let i = 0; i < grants.length; i++)
		if (grants[i]?.resourceName === resourceName) grant = grants[i];
	const verify = own(options, "verify");
	const maxInFlight = own(options, "maxInFlight");
	const timeoutMs = own(options, "timeoutMs");
	const get = own(port, "get");
	const set = own(port, "set");
	const remove = own(port, "delete");
	if (
		!grant ||
		typeof verify !== "function" ||
		types.isProxy(verify) ||
		typeof get !== "function" ||
		types.isProxy(get) ||
		typeof set !== "function" ||
		types.isProxy(set) ||
		typeof remove !== "function" ||
		types.isProxy(remove) ||
		typeof maxInFlight !== "number" ||
		!Number.isSafeInteger(maxInFlight) ||
		maxInFlight < 1 ||
		maxInFlight > 1_000 ||
		typeof timeoutMs !== "number" ||
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs < 1 ||
		timeoutMs > 300_000
	)
		throw new TypeError("bindle_kv.invalid_binding");
	const capturedGrant = grant;
	const verifyClaim = verify;
	const maximum = maxInFlight;
	const timeout = timeoutMs;
	const methods = { get, set, delete: remove };
	const bindleName = graph.bindleName;
	const applicationName = graph.applicationName;
	let active = true;
	let inFlight = 0;
	const lifecycle: AsyncComponentLifecycle = {
		available: () => active,
		occupied: () => inFlight !== 0,
		fail: () => {
			active = false;
		},
		starting: false,
		unresolved: false,
		deadline: 0,
	};
	function run(
		operation: BindleKvOperation,
		key: string,
		value?: Uint8Array,
	): Promise<KvOutcome<Uint8Array | undefined>> {
		if (
			typeof key !== "string" ||
			key.length > 4096 ||
			Buffer.byteLength(key, "utf8") > 4096
		)
			return Promise.resolve(deny("invalid-argument"));
		const bytes = operation === "set" ? copyBytes(value) : undefined;
		if (operation === "set" && !bytes)
			return Promise.resolve(deny("invalid-argument"));
		if (!active || !hasOperation(capturedGrant, operation))
			return Promise.resolve(deny("forbidden"));
		if (inFlight >= maximum) return Promise.resolve(deny("capacity-exhausted"));
		inFlight++;
		const deadline = monotonicNow() + timeout;
		let quarantined = false;
		const permit = (phase: "dispatch" | "disclose") => {
			try {
				const result = apply(verifyClaim, undefined, [
					Object.freeze({
						bindleName,
						applicationName,
						grant: capturedGrant,
						port,
						operation,
						key,
						phase,
					}),
				]);
				if (typeof result === "object" && result !== null) {
					synchronousResult(result);
					quarantined = true;
				}
				return (
					result === true &&
					active &&
					monotonicNow() < deadline &&
					(!lifecycle.starting || monotonicNow() < lifecycle.deadline)
				);
			} catch {
				return false;
			}
		};
		const release = () => {
			if (!quarantined) inFlight--;
		};
		if (!permit("dispatch")) {
			release();
			return Promise.resolve(
				deny(monotonicNow() >= deadline ? "unavailable" : "forbidden"),
			);
		}
		return new Promise((resolve) => {
			let responded = false;
			const finish = (result: KvOutcome<Uint8Array | undefined>) => {
				if (!responded) {
					responded = true;
					resolve(result);
				}
			};
			const failure = () =>
				operation === "get" ? deny("unavailable") : unknown();
			let dispatched = false;
			let timer: ReturnType<typeof setTimer>;
			try {
				timer = setTimer(
					() => finish(dispatched ? failure() : deny("unavailable")),
					Math.max(0, deadline - monotonicNow()),
				);
			} catch {
				release();
				finish(deny("unavailable"));
				return;
			}
			const cancelTimer = () => {
				try {
					clearTimer(timer);
				} catch {}
			};
			if (responded || monotonicNow() >= deadline) {
				cancelTimer();
				release();
				finish(deny("unavailable"));
				return;
			}
			let pending: unknown;
			try {
				dispatched = true;
				pending = apply(
					methods[operation],
					port,
					operation === "set" ? [key, bytes] : [key],
				);
			} catch {
				cancelTimer();
				quarantined = true;
				finish(failure());
				return;
			}
			if (!observablePromise(pending)) {
				cancelTimer();
				quarantined = true;
				finish(failure());
				return;
			}
			try {
				apply(then, pending, [
					(result: unknown) => {
						cancelTimer();
						if (responded) {
							release();
							return;
						}
						if (monotonicNow() >= deadline) {
							release();
							finish(failure());
							return;
						}
						if (!permit("disclose")) {
							release();
							finish(failure());
							return;
						}
						const status = own(result, witPort ? "tag" : "status");
						if (status === "denied") {
							const code = own(result, witPort ? "val" : "code");
							if (
								code === "invalid-argument" ||
								code === "forbidden" ||
								code === "capacity-exhausted" ||
								code === "unavailable"
							) {
								release();
								finish(deny(code));
								return;
							}
						} else if (status === "unknown" && operation !== "get") {
							const metadata = own(result, witPort ? "val" : "operation");
							const requestId = own(metadata, "requestId");
							const fingerprint = own(metadata, "fingerprint");
							const identity =
								typeof requestId === "string" &&
								requestId.length > 0 &&
								requestId.length <= 128 &&
								typeof fingerprint === "string" &&
								fingerprint.length > 0 &&
								fingerprint.length <= 128
									? Object.freeze({ requestId, fingerprint })
									: undefined;
							release();
							finish(unknown(identity));
							return;
						} else if (status === "ok") {
							if (witPort && operation !== "get") {
								release();
								finish(Object.freeze({ status: "ok", value: undefined }));
								return;
							}
							const valueKey = witPort ? "val" : "value";
							const field =
								typeof result === "object" &&
								result !== null &&
								!types.isProxy(result)
									? getDescriptor(result, valueKey)
									: undefined;
							if (!field || !hasOwn(field, "value") || !field.enumerable) {
								release();
								finish(failure());
								return;
							}
							const raw = own(result, valueKey);
							if (raw === undefined) {
								release();
								finish(Object.freeze({ status: "ok", value: undefined }));
								return;
							}
							const copied = operation === "get" ? copyBytes(raw) : undefined;
							if (copied) {
								release();
								finish(Object.freeze({ status: "ok", value: copied }));
								return;
							}
						}
						release();
						finish(failure());
					},
					() => {
						cancelTimer();
						release();
						finish(failure());
					},
				]);
			} catch {
				cancelTimer();
				quarantined = true;
				finish(failure());
			}
		});
	}
	const store: AsyncKvPort = Object.freeze({
		get: (key: string) => run("get", key),
		set: (key: string, value: Uint8Array) =>
			run("set", key, value) as Promise<KvOutcome<undefined>>,
		delete: (key: string) =>
			run("delete", key) as Promise<KvOutcome<undefined>>,
	});
	const mutation = (result: KvOutcome<undefined>): Wit.MutationOutcome => {
		if (result.status === "ok") return { tag: "ok" };
		if (result.status === "denied") return { tag: "denied", val: result.code };
		return { tag: "unknown", val: result.operation };
	};
	const wit: AsyncKvWitHost = Object.freeze({
		async get(key: string): Promise<Wit.ReadOutcome> {
			const result = await store.get(key);
			if (result.status === "ok") return { tag: "ok", val: result.value };
			return {
				tag: "denied",
				val: result.status === "denied" ? result.code : "unavailable",
			};
		},
		async set(key: string, value: Uint8Array): Promise<Wit.MutationOutcome> {
			return mutation(await store.set(key, value));
		},
		async delete(key: string): Promise<Wit.MutationOutcome> {
			return mutation(await store.delete(key));
		},
	});
	registerAsyncComponentHost(wit, lifecycle, "kv");
	return Object.freeze({
		grant: capturedGrant,
		store,
		wit,
		revoke() {
			active = false;
		},
	});
}

export async function instantiateBindleKvAsync<T>(
	host: AsyncKvWitHost,
	options: {
		readonly component: BindleKvAsyncComponent<T>;
		readonly verify: (
			component: BindleKvAsyncComponent<T>,
			host: AsyncKvWitHost,
		) => boolean;
		readonly timeoutMs?: number;
	},
): Promise<
	| { readonly status: "started"; readonly value: T }
	| { readonly status: "busy" | "unknown" }
> {
	return startAsyncComponent(host, options, {
		interfaceName: BINDLE_KV_WIT_INTERFACE,
		alias: kvAlias,
		errorPrefix: "bindle_kv",
	});
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof */
