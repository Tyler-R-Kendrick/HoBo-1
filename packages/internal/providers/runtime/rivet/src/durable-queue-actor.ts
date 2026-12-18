/* oxlint-disable anti-slop/no-runtime-typeof, anti-slop/no-unknown-parameters */
import { createHash } from "node:crypto";
import { performance } from "node:perf_hooks";
import { types } from "node:util";
import {
	type DurableQueueLimits,
	type DurableQueueOperation,
	parseDurableQueueLimits,
} from "@hobo/core";
import { createAtomicDurableQueue } from "@hobo/runtime-core/atomic-durable-queue";
import {
	createDurableQueueWitHost,
	type DurableQueueMethod,
	type DurableQueueWitHost,
} from "@hobo/runtime-core/durable-queue-host";
import { createSqliteAtomicQueueStore } from "@hobo/runtime-core/sqlite-atomic-queue-store";
import { actor } from "rivetkit";
import { db, type RawAccess } from "rivetkit/db";

export interface RivetDurableQueueContext {
	readonly name: string;
	readonly key: readonly string[];
	readonly db: RawAccess;
}
export interface RivetDurableQueueOptions {
	readonly actorName: string;
	readonly queueKey: string;
	readonly allow: readonly ("enqueue" | "dequeue")[];
	readonly semanticDigest: string;
	readonly limits: DurableQueueLimits;
	readonly now: () => number;
	readonly maxInFlight: number;
	readonly timeoutMs: number;
	readonly authorize: (
		claim: Readonly<{
			actorName: string;
			actorKey: readonly string[];
			method: DurableQueueMethod | "limits";
			phase: "dispatch" | "disclose" | "database";
			operation?: DurableQueueOperation;
		}>,
	) => boolean;
}
export interface RivetDurableQueueBinding {
	readonly actor: ReturnType<typeof defineQueueActor>;
	readonly actorName: string;
	readonly semanticDigest: string;
	readonly allow: readonly ("enqueue" | "dequeue")[];
	readonly limits: DurableQueueLimits;
}

const queueBindings = new WeakMap<
	RivetDurableQueueBinding,
	{
		readonly database: object;
		readonly definition: ReturnType<typeof defineQueueActor>;
	}
>();

export function isRivetDurableQueueBinding(
	value: unknown,
): value is RivetDurableQueueBinding {
	try {
		if (typeof value !== "object" || value === null || types.isProxy(value))
			return false;
		const binding = value as RivetDurableQueueBinding;
		const identity = queueBindings.get(binding);
		return (
			identity !== undefined &&
			binding.actor === identity.definition &&
			Object.getOwnPropertyDescriptor(binding.actor.config, "db")?.value ===
				identity.database
		);
	} catch {
		return false;
	}
}

export function createRivetDurableQueueActor(
	options: RivetDurableQueueOptions,
): RivetDurableQueueBinding {
	const limits = parseDurableQueueLimits(options.limits);
	const {
		actorName,
		queueKey,
		semanticDigest: sourceDigest,
		allow: sourceAllow,
		now,
		maxInFlight,
		timeoutMs,
		authorize,
	} = options;
	if (
		typeof actorName !== "string" ||
		!/^[A-Za-z0-9._:-]{1,128}$/u.test(actorName) ||
		typeof sourceDigest !== "string" ||
		!/^sha256:[0-9a-f]{64}$/u.test(sourceDigest) ||
		typeof queueKey !== "string" ||
		!/^[A-Za-z0-9._:-]{1,128}$/u.test(queueKey) ||
		!Number.isSafeInteger(maxInFlight) ||
		maxInFlight < 1 ||
		maxInFlight > 1000 ||
		!Number.isSafeInteger(timeoutMs) ||
		timeoutMs < 1 ||
		timeoutMs > 300_000 ||
		typeof now !== "function" ||
		typeof authorize !== "function"
	)
		throw new TypeError("rivet_queue.invalid_options");
	if (
		types.isProxy(sourceAllow) ||
		!Array.isArray(sourceAllow) ||
		sourceAllow.length > 2 ||
		Reflect.ownKeys(sourceAllow).length !== sourceAllow.length + 1
	)
		throw new TypeError("rivet_queue.invalid_allow");
	const allow: ("enqueue" | "dequeue")[] = [];
	for (let index = 0; index < sourceAllow.length; index++) {
		const field = Object.getOwnPropertyDescriptor(sourceAllow, String(index));
		if (
			field?.enumerable !== true ||
			!Object.hasOwn(field, "value") ||
			(field.value !== "enqueue" && field.value !== "dequeue") ||
			allow.includes(field.value)
		)
			throw new TypeError("rivet_queue.invalid_allow");
		allow.push(field.value);
	}
	allow.sort();
	Object.freeze(allow);
	const semanticDigest = `sha256:${createHash("sha256")
		.update(
			JSON.stringify([
				"hobo.rivet.durable-queue/v1",
				sourceDigest,
				actorName,
				queueKey,
				limits,
				allow,
				maxInFlight,
				timeoutMs,
			]),
		)
		.digest("hex")}`;
	let active = 0;
	function host(context: RivetDurableQueueContext) {
		const deadline = performance.now() + timeoutMs;
		const key = Object.freeze([...context.key]);
		const admitted = active < maxInFlight;
		if (admitted) active++;
		let returned = false;
		let pending = 0;
		let released = false;
		let quarantined = false;
		let claim: Parameters<RivetDurableQueueOptions["authorize"]>[0] | undefined;
		const release = () => {
			if (admitted && returned && pending === 0 && !released && !quarantined) {
				released = true;
				active--;
			}
		};
		const verify = (phase: "dispatch" | "disclose" | "database") => {
			try {
				if (
					!admitted ||
					returned ||
					performance.now() >= deadline ||
					context.name !== actorName ||
					key.length === 0 ||
					key.length > 16 ||
					!key.every((part) => /^[A-Za-z0-9._:-]{1,128}$/u.test(part)) ||
					claim === undefined ||
					(claim.method !== "limits" &&
						!allow.includes(claim.method === "enqueue" ? "enqueue" : "dequeue"))
				)
					return false;
				const result: unknown = authorize(Object.freeze({ ...claim, phase }));
				if (typeof result === "boolean")
					return result && performance.now() < deadline;
				if (
					types.isPromise(result) &&
					Object.getPrototypeOf(result) === Promise.prototype
				) {
					pending++;
					try {
						void Promise.prototype.then.call(
							result,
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
		const store = createSqliteAtomicQueueStore({
			queueKey,
			database: {
				async execute(query, ...args) {
					if (!verify("database")) throw new Error("rivet_queue.unavailable");
					pending++;
					try {
						return await context.db.execute(query, ...args);
					} finally {
						pending--;
						release();
					}
				},
			},
		});
		const queue = createAtomicDurableQueue({ store, limits, now });
		const wit = createDurableQueueWitHost(queue, {
			limits,
			now,
			timeoutMs,
			maxInFlight: 1,
			authorize(request) {
				claim = Object.freeze({ actorName, actorKey: key, ...request });
				return verify(request.phase);
			},
		});
		return {
			wit,
			finish() {
				returned = true;
				release();
			},
		};
	}
	async function invoke<K extends keyof DurableQueueWitHost>(
		context: RivetDurableQueueContext,
		method: K,
		...args: Parameters<DurableQueueWitHost[K]>
	): Promise<Awaited<ReturnType<DurableQueueWitHost[K]>>> {
		const { wit, finish } = host(context);
		try {
			const call = wit[method] as (
				...values: Parameters<DurableQueueWitHost[K]>
			) => ReturnType<DurableQueueWitHost[K]>;
			return (await call(...args)) as Awaited<
				ReturnType<DurableQueueWitHost[K]>
			>;
		} finally {
			finish();
		}
	}
	const definition = defineQueueActor(invoke);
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
		allow,
		limits,
	});
	queueBindings.set(binding, { database, definition });
	return binding;
}

type HostResult<K extends keyof DurableQueueWitHost> = Promise<
	Awaited<ReturnType<DurableQueueWitHost[K]>>
>;

function defineQueueActor(
	invoke: <K extends keyof DurableQueueWitHost>(
		context: RivetDurableQueueContext,
		method: K,
		...args: Parameters<DurableQueueWitHost[K]>
	) => HostResult<K>,
) {
	return actor({
		db: db({ onMigrate: async () => {} }),
		actions: {
			limits: (context): HostResult<"limits"> => invoke(context, "limits"),
			enqueue: (
				context,
				input: Parameters<DurableQueueWitHost["enqueue"]>[0],
			): HostResult<"enqueue"> => invoke(context, "enqueue", input),
			dequeue: (
				context,
				input: Parameters<DurableQueueWitHost["dequeue"]>[0],
			): HostResult<"dequeue"> => invoke(context, "dequeue", input),
			complete: (
				context,
				input: Parameters<DurableQueueWitHost["complete"]>[0],
			): HostResult<"complete"> => invoke(context, "complete", input),
			release: (
				context,
				input: Parameters<DurableQueueWitHost["release"]>[0],
			): HostResult<"release"> => invoke(context, "release", input),
			extendLease: (
				context,
				input: Parameters<DurableQueueWitHost["extendLease"]>[0],
			): HostResult<"extendLease"> => invoke(context, "extendLease", input),
		},
	});
}
