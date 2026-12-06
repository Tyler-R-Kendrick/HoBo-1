/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-object-parameters, anti-slop/no-reflect-apply */
import { performance } from "node:perf_hooks";
import { types } from "node:util";
import {
	ATOMIC_DOCUMENT_MAX_BATCH,
	ATOMIC_DOCUMENT_MAX_BATCH_BYTES,
	ATOMIC_DOCUMENT_MAX_KEY_BYTES,
	ATOMIC_DOCUMENT_MAX_RECORD_BYTES,
	type AtomicDocumentChange,
	type AtomicDocumentExecutor,
	AtomicDocumentOutcomeUnknown,
} from "@hobo/data-core";
import type {
	RivetDocumentChange,
	RivetDocumentMethod,
} from "./document-actor.js";

export interface RivetDocumentTransport {
	get(key: string): Promise<unknown>;
	insert(key: string, value: string): Promise<unknown>;
	transact(changes: readonly RivetDocumentChange[]): Promise<unknown>;
}
export interface RivetDocumentClientOptions {
	readonly actorName: string;
	readonly actorId: string;
	readonly actorKey: readonly string[];
	readonly semanticDigest: string;
	readonly transport: RivetDocumentTransport;
	readonly maxInFlight: number;
	readonly timeoutMs: number;
	readonly verify: (
		claim: Readonly<{
			actorName: string;
			actorId: string;
			actorKey: readonly string[];
			semanticDigest: string;
			transport: RivetDocumentTransport;
			operation: RivetDocumentMethod;
			phase: "dispatch" | "disclose";
			keys: readonly string[];
		}>,
	) => boolean;
}
export class RivetDocumentClientError extends Error {
	constructor(
		readonly code: "invalid" | "denied" | "capacity" | "unavailable",
	) {
		super(`rivet_document_client.${code}`);
		this.name = "RivetDocumentClientError";
	}
}
function text(value: unknown, max: number, allowEmpty: boolean): string {
	if (
		typeof value !== "string" ||
		(!allowEmpty && value.length === 0) ||
		/[\uD800-\uDFFF]/u.test(value) ||
		Buffer.byteLength(value, "utf8") > max
	)
		throw new RivetDocumentClientError("invalid");
	return value;
}
function field(value: object, key: string): unknown {
	const property = Object.getOwnPropertyDescriptor(value, key);
	if (!property || !Object.hasOwn(property, "value") || !property.enumerable)
		throw new RivetDocumentClientError("invalid");
	return property.value;
}
export function createRivetDocumentClient(
	options: RivetDocumentClientOptions,
): AtomicDocumentExecutor {
	const {
		actorName,
		actorId,
		actorKey,
		semanticDigest,
		transport,
		maxInFlight,
		timeoutMs,
		verify,
	} = options;
	if (
		typeof actorName !== "string" ||
		!/^[A-Za-z0-9._:-]{1,128}$/u.test(actorName) ||
		typeof actorId !== "string" ||
		!/^[A-Za-z0-9._:-]{1,128}$/u.test(actorId) ||
		typeof semanticDigest !== "string" ||
		!/^sha256:[0-9a-f]{64}$/u.test(semanticDigest) ||
		!Array.isArray(actorKey) ||
		types.isProxy(actorKey) ||
		actorKey.length < 1 ||
		actorKey.length > 16 ||
		Reflect.ownKeys(actorKey).length !== actorKey.length + 1 ||
		typeof transport !== "object" ||
		transport === null ||
		types.isProxy(transport) ||
		typeof verify !== "function" ||
		types.isProxy(verify) ||
		!Number.isSafeInteger(maxInFlight) ||
		maxInFlight < 1 ||
		maxInFlight > 32 ||
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs < 1 ||
		timeoutMs > 300_000
	)
		throw new RivetDocumentClientError("invalid");
	const capturedKey: string[] = [];
	for (let i = 0; i < actorKey.length; i++) {
		const part = text(field(actorKey, String(i)), 128, false);
		if (!/^[A-Za-z0-9._:-]+$/u.test(part))
			throw new RivetDocumentClientError("invalid");
		capturedKey.push(part);
	}
	Object.freeze(capturedKey);
	const get = field(transport, "get");
	const insert = field(transport, "insert");
	const transact = field(transport, "transact");
	if (
		typeof get !== "function" ||
		types.isProxy(get) ||
		typeof insert !== "function" ||
		types.isProxy(insert) ||
		typeof transact !== "function" ||
		types.isProxy(transact)
	)
		throw new RivetDocumentClientError("invalid");
	let active = 0;
	async function call<T>(
		operation: RivetDocumentMethod,
		keys: readonly string[],
		dispatch: () => Promise<unknown>,
		parse: (result: unknown) => T,
	): Promise<T> {
		if (active >= maxInFlight) throw new RivetDocumentClientError("capacity");
		active++;
		const deadline = performance.now() + timeoutMs;
		const capturedKeys = Object.freeze([...keys]);
		let returned = false;
		let pending = 0;
		let released = false;
		let quarantined = false;
		let started = false;
		const release = () => {
			if (returned && pending === 0 && !released && !quarantined) {
				released = true;
				active--;
			}
		};
		const permitted = (phase: "dispatch" | "disclose") => {
			try {
				if (
					returned ||
					performance.now() >= deadline ||
					field(transport, "get") !== get ||
					field(transport, "insert") !== insert ||
					field(transport, "transact") !== transact
				)
					return false;
				const decision: unknown = verify(
					Object.freeze({
						actorName,
						actorId,
						actorKey: capturedKey,
						semanticDigest,
						transport,
						operation,
						phase,
						keys: capturedKeys,
					}),
				);
				if (typeof decision === "boolean")
					return decision && performance.now() < deadline;
				if (
					types.isPromise(decision) &&
					Object.getPrototypeOf(decision) === Promise.prototype
				) {
					pending++;
					try {
						void Promise.prototype.then.call(
							decision,
							() => {
								pending--;
								release();
							},
							() => {
								pending--;
								release();
							},
						);
					} catch {
						pending--;
						quarantined = true;
					}
				} else quarantined = true;
				return false;
			} catch {
				return false;
			}
		};
		let timer: ReturnType<typeof setTimeout> | undefined;
		try {
			if (!permitted("dispatch"))
				throw new RivetDocumentClientError(
					performance.now() >= deadline ? "unavailable" : "denied",
				);
			pending++;
			const request = Promise.resolve()
				.then(() => {
					if (performance.now() >= deadline)
						throw new RivetDocumentClientError("unavailable");
					started = true;
					return dispatch();
				})
				.finally(() => {
					pending--;
					release();
				});
			const result = await Promise.race([
				request,
				new Promise<never>((_, reject) => {
					timer = setTimeout(
						() => reject(new RivetDocumentClientError("unavailable")),
						Math.max(0, deadline - performance.now()),
					);
				}),
			]);
			if (!permitted("disclose"))
				throw new RivetDocumentClientError(
					performance.now() >= deadline ? "unavailable" : "denied",
				);
			try {
				return parse(result);
			} catch {
				throw new RivetDocumentClientError("unavailable");
			}
		} catch (cause) {
			if (operation !== "get" && started)
				throw new AtomicDocumentOutcomeUnknown(cause);
			if (cause instanceof RivetDocumentClientError) throw cause;
			throw new RivetDocumentClientError("unavailable");
		} finally {
			if (timer !== undefined) clearTimeout(timer);
			returned = true;
			release();
		}
	}
	return Object.freeze({
		async get(key: string) {
			const name = text(key, ATOMIC_DOCUMENT_MAX_KEY_BYTES, false);
			return call(
				"get",
				[name],
				() => Reflect.apply(get, transport, [name]),
				(value) => {
					if (
						!value ||
						typeof value !== "object" ||
						types.isProxy(value) ||
						Array.isArray(value)
					)
						throw new RivetDocumentClientError("unavailable");
					const found = field(value, "found");
					if (found === false && Reflect.ownKeys(value).length === 1)
						return undefined;
					if (found === true && Reflect.ownKeys(value).length === 2)
						return text(
							field(value, "value"),
							ATOMIC_DOCUMENT_MAX_RECORD_BYTES,
							true,
						);
					throw new RivetDocumentClientError("unavailable");
				},
			);
		},
		async insertIfAbsent(key: string, value: string) {
			const name = text(key, ATOMIC_DOCUMENT_MAX_KEY_BYTES, false);
			const content = text(value, ATOMIC_DOCUMENT_MAX_RECORD_BYTES, true);
			return call(
				"insert",
				[name],
				() => Reflect.apply(insert, transport, [name, content]),
				(result) => {
					if (typeof result !== "boolean")
						throw new RivetDocumentClientError("unavailable");
					return result;
				},
			);
		},
		async transact(changes: readonly AtomicDocumentChange[]) {
			if (
				!Array.isArray(changes) ||
				types.isProxy(changes) ||
				changes.length < 1 ||
				changes.length > ATOMIC_DOCUMENT_MAX_BATCH ||
				Reflect.ownKeys(changes).length !== changes.length + 1
			)
				throw new RivetDocumentClientError("invalid");
			const snapshot: RivetDocumentChange[] = [];
			const keys: string[] = [];
			let size = 0;
			for (let i = 0; i < changes.length; i++) {
				const item = field(changes, String(i));
				if (
					!item ||
					typeof item !== "object" ||
					types.isProxy(item) ||
					Reflect.ownKeys(item).length !== 2
				)
					throw new RivetDocumentClientError("invalid");
				const name = text(
					field(item, "key"),
					ATOMIC_DOCUMENT_MAX_KEY_BYTES,
					false,
				);
				const value = field(item, "value");
				if (keys.includes(name)) throw new RivetDocumentClientError("invalid");
				const content =
					value === undefined
						? undefined
						: text(value, ATOMIC_DOCUMENT_MAX_RECORD_BYTES, true);
				size +=
					Buffer.byteLength(name, "utf8") +
					(content === undefined ? 0 : Buffer.byteLength(content, "utf8"));
				if (size > ATOMIC_DOCUMENT_MAX_BATCH_BYTES)
					throw new RivetDocumentClientError("invalid");
				keys.push(name);
				snapshot.push(
					Object.freeze(
						content === undefined
							? { kind: "delete", key: name }
							: { kind: "set", key: name, value: content },
					),
				);
			}
			Object.freeze(snapshot);
			await call(
				"transact",
				keys,
				() => Reflect.apply(transact, transport, [snapshot]),
				(result) => {
					if (result !== true)
						throw new RivetDocumentClientError("unavailable");
				},
			);
		},
	});
}
