/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof */
import { createHash } from "node:crypto";
import { types } from "node:util";
import type * as Wit from "@hobo/runtime-wit/blobstore";
import {
	aliasAsyncComponentHost,
	startAsyncComponent,
} from "./bindle-async-component.js";
import {
	type BindleBucketGrant,
	type BindleBucketOperation,
	type BindleResourceGraph,
	compileBindleBucketGrants,
} from "./bindle-bucket-grants.js";
import {
	type AsyncKvPort,
	createBindleKvScope,
	type KvOutcome,
} from "./bindle-kv-host.js";

export const BINDLE_BUCKET_LIMITS = Object.freeze({
	nameBytes: 512,
	contentTypeBytes: 512,
	bodyBytes: 20_480,
});
export interface BindleBucketObject {
	readonly name: string;
	readonly contentType: string;
	readonly digest: string;
	readonly size: number;
	readonly body: Uint8Array;
}
export interface BindleBucketClaim {
	readonly bindleName: string;
	readonly applicationName: string;
	readonly grant: BindleBucketGrant;
	readonly port: AsyncKvPort;
	readonly operation: BindleBucketOperation;
	readonly name: string;
	readonly namespace: string;
	readonly storageKey: string;
	readonly layout: "hobo-bucket-v1";
	readonly phase: "dispatch" | "disclose";
}
export interface AsyncBucketPort {
	readonly read: (
		name: string,
	) => Promise<KvOutcome<BindleBucketObject | undefined>>;
	readonly write: (object: BindleBucketObject) => Promise<KvOutcome<undefined>>;
	readonly delete: (name: string) => Promise<KvOutcome<undefined>>;
}
export type AsyncBucketWitHost = Pick<typeof Wit, "read" | "write" | "delete">;
export const BINDLE_BUCKET_WIT_INTERFACE = "hobo:blobstore/store@0.1.0";
const bucketAlias = "hobo:blobstore/store";
export type BindleBucketAsyncImports = Readonly<{
	readonly [BINDLE_BUCKET_WIT_INTERFACE]: AsyncBucketWitHost;
	readonly [bucketAlias]: AsyncBucketWitHost;
}>;
export interface BindleBucketAsyncComponent<T> {
	readonly digest: string;
	readonly imports: readonly string[];
	readonly instantiate: (imports: BindleBucketAsyncImports) => T | Promise<T>;
}
const apply = Reflect.apply;
const getDescriptor = Object.getOwnPropertyDescriptor;
const hasOwn = Object.hasOwn;
const typedArray = Object.getPrototypeOf(Uint8Array.prototype);
const byteLength = getDescriptor(typedArray, "byteLength")?.get;
const buffer = getDescriptor(typedArray, "buffer")?.get;
const setBytes = typedArray.set;
const denied = (
	code: "invalid-argument" | "unavailable",
): KvOutcome<never> => ({ status: "denied", code });
function nameOk(name: unknown): name is string {
	return (
		typeof name === "string" &&
		name.length > 0 &&
		name.length <= BINDLE_BUCKET_LIMITS.nameBytes &&
		!/[\p{Cc}\p{Cs}]/u.test(name) &&
		Buffer.byteLength(name, "utf8") <= BINDLE_BUCKET_LIMITS.nameBytes
	);
}
function field(value: unknown, key: string): unknown {
	if (
		typeof value !== "object" ||
		value === null ||
		types.isProxy(value) ||
		Array.isArray(value)
	)
		return undefined;
	const descriptor = getDescriptor(value, key);
	return descriptor && hasOwn(descriptor, "value") && descriptor.enumerable
		? descriptor.value
		: undefined;
}
function copy(value: unknown): Uint8Array | undefined {
	try {
		if (
			!types.isUint8Array(value) ||
			types.isProxy(value) ||
			!byteLength ||
			!buffer
		)
			return undefined;
		const length = apply(byteLength, value, []);
		if (
			!Number.isSafeInteger(length) ||
			length > BINDLE_BUCKET_LIMITS.bodyBytes ||
			types.isSharedArrayBuffer(apply(buffer, value, []))
		)
			return undefined;
		const bytes = new Uint8Array(length);
		apply(setBytes, bytes, [value]);
		return bytes;
	} catch {
		return undefined;
	}
}
function capture(value: unknown): BindleBucketObject | undefined {
	const name = field(value, "name");
	const contentType = field(value, "contentType");
	const digest = field(value, "digest");
	const size = field(value, "size");
	const body = copy(field(value, "body"));
	if (
		!nameOk(name) ||
		typeof contentType !== "string" ||
		contentType.length === 0 ||
		contentType.length > BINDLE_BUCKET_LIMITS.contentTypeBytes ||
		!/^[\x20-\x7e]+$/u.test(contentType) ||
		typeof digest !== "string" ||
		!/^sha256:[a-f0-9]{64}$/u.test(digest) ||
		!body ||
		size !== body.byteLength ||
		digest !== `sha256:${createHash("sha256").update(body).digest("hex")}`
	)
		return undefined;
	return { name, contentType, digest, size: body.byteLength, body };
}
export function createBindleBucketScope(
	graph: BindleResourceGraph,
	resourceName: string,
	port: AsyncKvPort,
	options: {
		readonly maxInFlight: number;
		readonly timeoutMs: number;
		readonly verify: (claim: BindleBucketClaim) => boolean;
	},
): {
	readonly grant: BindleBucketGrant;
	readonly store: AsyncBucketPort;
	readonly wit: AsyncBucketWitHost;
	readonly revoke: () => void;
} {
	const grants = compileBindleBucketGrants(graph);
	let grant: BindleBucketGrant | undefined;
	for (let i = 0; i < grants.length; i++)
		if (grants[i]?.resourceName === resourceName) grant = grants[i];
	const verify = field(options, "verify");
	const maxInFlight = field(options, "maxInFlight");
	const timeoutMs = field(options, "timeoutMs");
	if (
		!grant ||
		typeof verify !== "function" ||
		types.isProxy(verify) ||
		typeof maxInFlight !== "number" ||
		typeof timeoutMs !== "number"
	)
		throw new TypeError("bindle_bucket.invalid_binding");
	const capturedGrant = grant;
	const bindleName = graph.bindleName;
	const applicationName = graph.applicationName;
	const allowed: string[] = [];
	for (let i = 0; i < grant.allow.length; i++)
		allowed.push(
			grant.allow[i] === "read"
				? "get"
				: grant.allow[i] === "write"
					? "set"
					: "delete",
		);
	const synthetic = {
		bindleName,
		applicationName,
		resources: {
			[applicationName]: {
				name: applicationName,
				kind: "application",
				declaredAllow: [],
				dependsOn: ["kv"],
			},
			[resourceName]: {
				name: resourceName,
				kind: "kv",
				declaredAllow: allowed,
				dependsOn: [],
			},
		},
		edges: [{ from: applicationName, to: resourceName }],
	};
	const prefix = `bucket:${createHash("sha256")
		.update(JSON.stringify([bindleName, resourceName]))
		.digest("hex")}:`;
	const key = (name: string) =>
		prefix + Buffer.from(name, "utf8").toString("base64url");
	const scoped = createBindleKvScope(synthetic, resourceName, port, {
		maxInFlight,
		timeoutMs,
		verify: (claim) => {
			const name = Buffer.from(
				claim.key.slice(prefix.length),
				"base64url",
			).toString("utf8");
			if (
				!claim.key.startsWith(prefix) ||
				!nameOk(name) ||
				key(name) !== claim.key
			)
				return false;
			const operation =
				claim.operation === "get"
					? "read"
					: claim.operation === "set"
						? "write"
						: "delete";
			return apply(verify, undefined, [
				Object.freeze({
					bindleName,
					applicationName,
					grant: capturedGrant,
					port,
					operation,
					name,
					namespace: prefix,
					storageKey: claim.key,
					layout: "hobo-bucket-v1",
					phase: claim.phase,
				}),
			]);
		},
	});
	const store: AsyncBucketPort = Object.freeze({
		async read(
			name: string,
		): Promise<KvOutcome<BindleBucketObject | undefined>> {
			if (!nameOk(name)) return denied("invalid-argument");
			const result = await scoped.store.get(key(name));
			if (result.status !== "ok") return result;
			if (result.value === undefined) return { status: "ok", value: undefined };
			try {
				const raw: unknown = JSON.parse(
					Buffer.from(result.value).toString("utf8"),
				);
				const encoded = field(raw, "body");
				if (
					typeof encoded !== "string" ||
					encoded.length > 28_000 ||
					!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(
						encoded,
					)
				)
					return denied("unavailable");
				const object = capture({
					name: field(raw, "name"),
					contentType: field(raw, "contentType"),
					digest: field(raw, "digest"),
					size: field(raw, "size"),
					body: new Uint8Array(Buffer.from(encoded, "base64")),
				});
				return object && object.name === name
					? { status: "ok", value: object }
					: denied("unavailable");
			} catch {
				return denied("unavailable");
			}
		},
		async write(input: BindleBucketObject) {
			const object = capture(input);
			if (!object) return denied("invalid-argument");
			const encoded = Buffer.from(
				JSON.stringify({
					name: object.name,
					contentType: object.contentType,
					digest: object.digest,
					size: object.size,
					body: Buffer.from(object.body).toString("base64"),
				}),
				"utf8",
			);
			return scoped.store.set(key(object.name), encoded);
		},
		async delete(name: string) {
			if (!nameOk(name)) return denied("invalid-argument");
			return scoped.store.delete(key(name));
		},
	});
	const mutation = (result: KvOutcome<undefined>): Wit.MutationOutcome => {
		if (result.status === "ok") return { tag: "ok" };
		if (result.status === "denied") return { tag: "denied", val: result.code };
		return { tag: "unknown", val: result.operation };
	};
	const wit: AsyncBucketWitHost = Object.freeze({
		async read(name: string): Promise<Wit.ReadOutcome> {
			const result = await store.read(name);
			if (result.status !== "ok")
				return {
					tag: "denied",
					val: result.status === "denied" ? result.code : "unavailable",
				};
			if (!result.value) return { tag: "ok", val: undefined };
			return {
				tag: "ok",
				val: { ...result.value, size: BigInt(result.value.size) },
			};
		},
		async write(value: Wit.Object): Promise<Wit.MutationOutcome> {
			const size = field(value, "size");
			const name = field(value, "name");
			const contentType = field(value, "contentType");
			const digest = field(value, "digest");
			const body = copy(field(value, "body"));
			if (
				typeof size !== "bigint" ||
				size < 0n ||
				size > BigInt(BINDLE_BUCKET_LIMITS.bodyBytes) ||
				typeof name !== "string" ||
				typeof contentType !== "string" ||
				typeof digest !== "string" ||
				!body
			)
				return { tag: "denied", val: "invalid-argument" };
			return mutation(
				await store.write({
					name,
					contentType,
					digest,
					size: Number(size),
					body,
				}),
			);
		},
		async delete(name: string): Promise<Wit.MutationOutcome> {
			return mutation(await store.delete(name));
		},
	});
	aliasAsyncComponentHost(scoped.wit, wit);
	return Object.freeze({
		grant: capturedGrant,
		store,
		wit,
		revoke: scoped.revoke,
	});
}

export async function instantiateBindleBucketAsync<T>(
	host: AsyncBucketWitHost,
	options: {
		readonly component: BindleBucketAsyncComponent<T>;
		readonly verify: (
			component: BindleBucketAsyncComponent<T>,
			host: AsyncBucketWitHost,
		) => boolean;
		readonly timeoutMs?: number;
	},
): Promise<
	| { readonly status: "started"; readonly value: T }
	| { readonly status: "busy" | "unknown" }
> {
	return startAsyncComponent(host, options, {
		interfaceName: BINDLE_BUCKET_WIT_INTERFACE,
		alias: bucketAlias,
		errorPrefix: "bindle_bucket",
	});
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof */
