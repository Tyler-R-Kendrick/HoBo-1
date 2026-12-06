/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters, anti-slop/no-unsafe-dictionary-type */
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { types } from "node:util";
import {
	ATOMIC_DOCUMENT_MAX_BATCH,
	type AtomicDocumentChange,
} from "@hobo/data-core";
import {
	createSqliteDocumentExecutor,
	initializeSqliteDocumentDatabase,
	type SqliteDocumentDatabase,
	type SqliteDocumentTransaction,
} from "@hobo/data-sqlite/atomic-document";
import { actor } from "rivetkit";
import { db, type RawAccess } from "rivetkit/db";

export interface RivetDocumentContext {
	readonly name: string;
	readonly key: readonly string[];
	readonly db: RawAccess;
}
export type RivetDocumentChange =
	| Readonly<{ kind: "set"; key: string; value: string }>
	| Readonly<{ kind: "delete"; key: string }>;
export type RivetDocumentMethod = "get" | "insert" | "transact";
export interface RivetDocumentOptions {
	readonly actorName: string;
	readonly semanticDigest: string;
	readonly maxInFlight: number;
	readonly timeoutMs: number;
	readonly authorize: (
		claim: Readonly<{
			actorName: string;
			actorKey: readonly string[];
			operation: RivetDocumentMethod;
			phase: "dispatch" | "disclose" | "database";
			keys: readonly string[];
		}>,
	) => boolean;
}
export interface RivetDocumentBinding {
	readonly actor: ReturnType<typeof defineDocumentActor>;
	readonly actorName: string;
	readonly semanticDigest: string;
}
const bindings = new WeakMap<
	RivetDocumentBinding,
	{ definition: ReturnType<typeof defineDocumentActor>; database: object }
>();
export function isRivetDocumentBinding(
	value: unknown,
): value is RivetDocumentBinding {
	try {
		if (!value || typeof value !== "object" || types.isProxy(value))
			return false;
		const binding = value as RivetDocumentBinding;
		const original = bindings.get(binding);
		return (
			original !== undefined &&
			binding.actor === original.definition &&
			Object.getOwnPropertyDescriptor(binding.actor.config, "db")?.value ===
				original.database
		);
	} catch {
		return false;
	}
}
function convertChanges(
	value: readonly RivetDocumentChange[],
): AtomicDocumentChange[] {
	if (
		!Array.isArray(value) ||
		types.isProxy(value) ||
		value.length < 1 ||
		value.length > ATOMIC_DOCUMENT_MAX_BATCH ||
		Reflect.ownKeys(value).length !== value.length + 1
	)
		throw new TypeError("rivet_document.invalid_changes");
	const result: AtomicDocumentChange[] = [];
	for (let i = 0; i < value.length; i++) {
		const entry = Object.getOwnPropertyDescriptor(value, String(i));
		const item =
			entry && Object.hasOwn(entry, "value") ? entry.value : undefined;
		if (!item || typeof item !== "object" || types.isProxy(item))
			throw new TypeError("rivet_document.invalid_changes");
		const kind = Object.getOwnPropertyDescriptor(item, "kind");
		const key = Object.getOwnPropertyDescriptor(item, "key");
		const content = Object.getOwnPropertyDescriptor(item, "value");
		if (
			!kind ||
			!key ||
			!Object.hasOwn(kind, "value") ||
			!Object.hasOwn(key, "value") ||
			typeof key.value !== "string"
		)
			throw new TypeError("rivet_document.invalid_changes");
		if (kind.value === "delete" && Reflect.ownKeys(item).length === 2)
			result.push({ key: key.value, value: undefined });
		else if (
			kind.value === "set" &&
			Reflect.ownKeys(item).length === 3 &&
			content &&
			Object.hasOwn(content, "value") &&
			typeof content.value === "string"
		)
			result.push({ key: key.value, value: content.value });
		else throw new TypeError("rivet_document.invalid_changes");
	}
	return result;
}
export function createRivetDocumentActor(
	options: RivetDocumentOptions,
): RivetDocumentBinding {
	const {
		actorName,
		semanticDigest: sourceDigest,
		maxInFlight,
		timeoutMs,
		authorize,
	} = options;
	if (
		typeof actorName !== "string" ||
		!/^[A-Za-z0-9._:-]{1,128}$/u.test(actorName) ||
		typeof sourceDigest !== "string" ||
		!/^sha256:[0-9a-f]{64}$/u.test(sourceDigest) ||
		!Number.isSafeInteger(maxInFlight) ||
		maxInFlight < 1 ||
		maxInFlight > 32 ||
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs < 1 ||
		timeoutMs > 300_000 ||
		typeof authorize !== "function" ||
		types.isProxy(authorize)
	)
		throw new TypeError("rivet_document.invalid_options");
	const semanticDigest = `sha256:${createHash("sha256")
		.update(
			JSON.stringify([
				"hobo.rivet.document/v1",
				sourceDigest,
				actorName,
				maxInFlight,
				timeoutMs,
			]),
		)
		.digest("hex")}`;
	let active = 0;
	async function invoke<T>(
		context: RivetDocumentContext,
		run: (
			executor: ReturnType<typeof createSqliteDocumentExecutor>,
		) => Promise<T>,
	): Promise<T> {
		if (
			typeof context !== "object" ||
			context === null ||
			types.isProxy(context)
		)
			throw new TypeError("rivet_document.invalid_context");
		const sourceKey = context.key;
		if (
			!Array.isArray(sourceKey) ||
			types.isProxy(sourceKey) ||
			sourceKey.length < 1 ||
			sourceKey.length > 16 ||
			Reflect.ownKeys(sourceKey).length !== sourceKey.length + 1
		)
			throw new TypeError("rivet_document.invalid_context");
		const parts: string[] = [];
		for (let index = 0; index < sourceKey.length; index++) {
			const field = Object.getOwnPropertyDescriptor(sourceKey, String(index));
			if (
				!field ||
				!Object.hasOwn(field, "value") ||
				typeof field.value !== "string" ||
				!/^[A-Za-z0-9._:-]{1,128}$/u.test(field.value)
			)
				throw new TypeError("rivet_document.invalid_context");
			parts.push(field.value);
		}
		const key = Object.freeze(parts);
		if (active >= maxInFlight) throw new Error("rivet_document.capacity");
		active++;
		const deadline = performance.now() + timeoutMs;
		let returned = false;
		let pending = 0;
		let released = false;
		let quarantined = false;
		let claim:
			| { operation: RivetDocumentMethod; keys: readonly string[] }
			| undefined;
		const release = () => {
			if (returned && pending === 0 && !released && !quarantined) {
				released = true;
				active--;
			}
		};
		const verify = (phase: "dispatch" | "disclose" | "database") => {
			try {
				if (
					returned ||
					performance.now() >= deadline ||
					context.name !== actorName ||
					key.length < 1 ||
					key.length > 16 ||
					!key.every((part) => /^[A-Za-z0-9._:-]{1,128}$/u.test(part)) ||
					claim === undefined
				)
					return false;
				const decision: unknown = authorize(
					Object.freeze({ actorName, actorKey: key, ...claim, phase }),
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
		const execute = async (
			target: SqliteDocumentTransaction,
			query: string,
			...parameters: string[]
		) => {
			if (!verify("database")) throw new Error("rivet_document.unavailable");
			pending++;
			try {
				return await target.execute(query, ...parameters);
			} finally {
				pending--;
				release();
			}
		};
		const database: SqliteDocumentDatabase = {
			execute: (query, ...parameters) =>
				execute(context.db, query, ...parameters),
			async transaction(operation) {
				if (!verify("database")) throw new Error("rivet_document.unavailable");
				pending++;
				try {
					return await context.db.transaction((tx) =>
						operation({
							execute: (query, ...parameters) =>
								execute(tx, query, ...parameters),
						}),
					);
				} finally {
					pending--;
					release();
				}
			},
		};
		const executor = createSqliteDocumentExecutor({
			database,
			maxInFlight: 1,
			timeoutMs,
			authorize: (request) => {
				claim = { operation: request.operation, keys: request.keys };
				return verify(request.phase);
			},
		});
		try {
			return await run(executor);
		} finally {
			returned = true;
			release();
		}
	}
	const definition = defineDocumentActor(invoke);
	const database: object = Object.getOwnPropertyDescriptor(
		definition.config,
		"db",
	)?.value;
	Object.freeze(database);
	Object.freeze(definition.config.actions);
	Object.freeze(definition.config.options);
	Object.freeze(definition.config);
	Object.freeze(definition);
	const binding = Object.freeze({
		actor: definition,
		actorName,
		semanticDigest,
	});
	bindings.set(binding, { definition, database });
	return binding;
}
function defineDocumentActor(
	invoke: <T>(
		context: RivetDocumentContext,
		run: (
			executor: ReturnType<typeof createSqliteDocumentExecutor>,
		) => Promise<T>,
	) => Promise<T>,
) {
	return actor({
		db: db({ onMigrate: initializeSqliteDocumentDatabase }),
		actions: {
			get: (context, key: string) =>
				invoke(context, async (executor) => {
					const value = await executor.get(key);
					return value === undefined
						? { found: false as const }
						: { found: true as const, value };
				}),
			insert: (context, key: string, value: string) =>
				invoke(context, (executor) => executor.insertIfAbsent(key, value)),
			transact: (context, changes: readonly RivetDocumentChange[]) =>
				invoke(context, async (executor) => {
					await executor.transact(convertChanges(changes));
					return true;
				}),
		},
	});
}
