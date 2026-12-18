/* oxlint-disable anti-slop/no-reflect-apply */
import { Buffer } from "node:buffer";
import { types } from "node:util";
import type { DurableObjectStorage } from "@alchemy.run/rivet";
import type { AsyncKvPort, KvOutcome } from "@hobo/runtime-core/bindle-kv-host";
import { createTimedOperationBoundary } from "@hobo/runtime-core/timed-operation-boundary";
import * as Effect from "effect/Effect";

export interface RivetDurableObjectKvOptions {
	readonly namespace: string;
	readonly maxInFlight: number;
	readonly timeoutMs: number;
}
const capacity = Object.freeze({
	status: "denied",
	code: "capacity-exhausted",
} as const);
const unavailable = Object.freeze({
	status: "denied",
	code: "unavailable",
} as const);
const invalid = Object.freeze({
	status: "denied",
	code: "invalid-argument",
} as const);
const unknown = Object.freeze({ status: "unknown" } as const);
const complete = Object.freeze({ status: "ok", value: undefined } as const);
const typedArray = Object.getPrototypeOf(Uint8Array.prototype);
const byteLength = Object.getOwnPropertyDescriptor(
	typedArray,
	"byteLength",
)?.get;
const buffer = Object.getOwnPropertyDescriptor(typedArray, "buffer")?.get;
const setBytes = typedArray.set;

function copyBytes(value: Uint8Array): Uint8Array | undefined {
	try {
		if (
			!types.isUint8Array(value) ||
			types.isProxy(value) ||
			!byteLength ||
			!buffer
		)
			return undefined;
		const size = Reflect.apply(byteLength, value, []);
		if (
			!Number.isSafeInteger(size) ||
			size > 1_048_576 ||
			types.isSharedArrayBuffer(Reflect.apply(buffer, value, []))
		)
			return undefined;
		const result = new Uint8Array(size);
		Reflect.apply(setBytes, result, [value]);
		return result;
	} catch {
		return undefined;
	}
}
/* oxlint-disable anti-slop/no-runtime-typeof */
function validKey(key: string): boolean {
	return (
		typeof key === "string" &&
		key.length <= 4096 &&
		Buffer.byteLength(key, "utf8") <= 4096
	);
}
/* oxlint-enable anti-slop/no-runtime-typeof */

/* oxlint-disable anti-slop/no-runtime-typeof */
export function createRivetDurableObjectKvPort(
	storage: Pick<DurableObjectStorage, "get" | "put" | "delete">,
	options: RivetDurableObjectKvOptions,
): AsyncKvPort {
	if (
		typeof options !== "object" ||
		options === null ||
		types.isProxy(options) ||
		typeof storage !== "object" ||
		storage === null ||
		types.isProxy(storage)
	)
		throw new TypeError("Invalid Rivet durable object key-value options");
	const namespace = Object.getOwnPropertyDescriptor(options, "namespace");
	const maximum = Object.getOwnPropertyDescriptor(options, "maxInFlight");
	const timeout = Object.getOwnPropertyDescriptor(options, "timeoutMs");
	if (
		!namespace ||
		!Object.hasOwn(namespace, "value") ||
		typeof namespace.value !== "string" ||
		!maximum ||
		!Object.hasOwn(maximum, "value") ||
		!timeout ||
		!Object.hasOwn(timeout, "value") ||
		namespace.value.length === 0 ||
		namespace.value.length > 128 ||
		Buffer.byteLength(namespace.value, "utf8") > 128 ||
		/[\p{Cc}\uD800-\uDFFF]/u.test(namespace.value) ||
		!Number.isSafeInteger(maximum.value) ||
		maximum.value < 1 ||
		maximum.value > 1000 ||
		!Number.isSafeInteger(timeout.value) ||
		timeout.value < 1 ||
		timeout.value > 300_000
	)
		throw new TypeError("Invalid Rivet durable object key-value options");
	for (const name of ["get", "put", "delete"]) {
		const method = Object.getOwnPropertyDescriptor(storage, name);
		if (
			!method ||
			!Object.hasOwn(method, "value") ||
			typeof method.value !== "function" ||
			types.isProxy(method.value)
		)
			throw new TypeError("Invalid Rivet durable object storage");
	}
	const prefix = `hobo:kv:${Buffer.byteLength(namespace.value, "utf8")}:${namespace.value}:`;
	const boundary = createTimedOperationBoundary(maximum.value, timeout.value);
	const get = storage.get.bind(storage);
	const put = storage.put.bind(storage);
	const remove = storage.delete.bind(storage);
	return Object.freeze({
		get(key: string): Promise<KvOutcome<Uint8Array | undefined>> {
			if (!validKey(key)) return Promise.resolve(invalid);
			return boundary.run<KvOutcome<Uint8Array | undefined>>(
				capacity,
				unavailable,
				async () => {
					try {
						const value = await Effect.runPromise(
							get<Uint8Array>(prefix + key),
						);
						if (value === undefined) return complete;
						const copy = copyBytes(value);
						return copy ? { status: "ok", value: copy } : unavailable;
					} catch {
						return unavailable;
					}
				},
			);
		},
		set(key: string, value: Uint8Array): Promise<KvOutcome<undefined>> {
			if (!validKey(key)) return Promise.resolve(invalid);
			const copy = copyBytes(value);
			if (!copy) return Promise.resolve(invalid);
			return boundary.run<KvOutcome<undefined>>(capacity, unknown, async () => {
				try {
					await Effect.runPromise(put(prefix + key, copy));
					return complete;
				} catch {
					return unknown;
				}
			});
		},
		delete(key: string): Promise<KvOutcome<undefined>> {
			if (!validKey(key)) return Promise.resolve(invalid);
			return boundary.run<KvOutcome<undefined>>(capacity, unknown, async () => {
				try {
					await Effect.runPromise(remove(prefix + key));
					return complete;
				} catch {
					return unknown;
				}
			});
		},
	});
}
/* oxlint-enable anti-slop/no-runtime-typeof */
