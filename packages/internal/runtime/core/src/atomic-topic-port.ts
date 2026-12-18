import { Buffer } from "node:buffer";
import { createHash } from "node:crypto";
import { types } from "node:util";
import type {
	DurableMessaging,
	DurableMessagingOperation,
	DurableMessagingOutcome,
} from "@hobo/core";
import {
	type AtomicTopicStore,
	createAtomicDurableTopicJournalStore,
} from "./atomic-topic-journal.js";
import { createDurableTopicCodec } from "./durable-topic-codec.js";
import { runDurableTopicJournalWithStore } from "./durable-topic-journal.js";
import {
	DURABLE_TOPIC_REDUCER_LIMITS,
	readDurableTopicAudit,
	reduceDurableTopicWithDeclaredTopics,
} from "./durable-topic-reducer.js";
import { synchronousResult } from "./synchronous-result.js";

const {
	array,
	deliveries,
	integer,
	message,
	permanentlyMalformedOperation,
	record,
	requestOperation,
	subscription,
	text,
} = createDurableTopicCodec(() => {
	throw new TypeError("durable_topic.invalid_value");
});
type Claim = Parameters<
	Parameters<typeof runDurableTopicJournalWithStore>[3]
>[0];
export interface AtomicTopicPortOptions {
	readonly store: AtomicTopicStore;
	readonly scope: { readonly tenant: string; readonly instance: string };
	readonly semanticDigest: string;
	readonly topic: string;
	readonly additionalTopics?: readonly string[];
	readonly now: () => number;
	readonly authorize: (claim: Claim) => boolean;
	readonly authorizeEvents?: (claim: AtomicTopicEventClaim) => boolean;
}
export interface AtomicTopicEventClaim {
	readonly tenant: string;
	readonly instance: string;
	readonly semanticDigest: string;
	readonly topics: readonly string[];
	readonly afterSequence: number;
	readonly limit: number;
}
export interface AtomicTopicPortIdentity {
	readonly store: AtomicTopicStore;
	readonly tenant: string;
	readonly instance: string;
	readonly semanticDigest: string;
	readonly topic: string;
	readonly topics: readonly string[];
}
const identities = new WeakMap<object, AtomicTopicPortIdentity>();
const busIdentities = new WeakMap<object, AtomicTopicPortIdentity>();
const arrayIncludes = Array.prototype.includes;
const apply = Reflect.apply;
/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */
export function inspectAtomicTopicPort(
	value: unknown,
): AtomicTopicPortIdentity | undefined {
	return typeof value === "object" && value !== null && !types.isProxy(value)
		? identities.get(value)
		: undefined;
}
export function createAtomicTopicPort(
	options: AtomicTopicPortOptions,
): DurableMessaging {
	const config = record(
		options,
		["store", "scope", "semanticDigest", "topic", "now", "authorize"],
		["additionalTopics", "authorizeEvents"],
	);
	const scope = record(config.scope, ["tenant", "instance"]);
	const tenant = text(scope.tenant, 128);
	const instance = text(scope.instance, 128);
	const sourceDigest = text(config.semanticDigest, 71);
	const topic = text(config.topic, DURABLE_TOPIC_REDUCER_LIMITS.nameBytes);
	const extra =
		config.additionalTopics === undefined
			? []
			: array(
					config.additionalTopics,
					DURABLE_TOPIC_REDUCER_LIMITS.topics - 1,
				).map((value) => text(value, DURABLE_TOPIC_REDUCER_LIMITS.nameBytes));
	const topics = Object.freeze([topic, ...extra].sort());
	if (new Set(topics).size !== topics.length)
		throw new TypeError("atomic_topic.duplicate_topic");
	const semanticDigest = `sha256:${createHash("sha256")
		.update(JSON.stringify(["atomic-topic/v1", sourceDigest, topics]))
		.digest("hex")}`;
	if (
		!/^sha256:[0-9a-f]{64}$/u.test(sourceDigest) ||
		typeof config.store !== "object" ||
		config.store === null ||
		types.isProxy(config.store) ||
		typeof config.now !== "function" ||
		types.isProxy(config.now) ||
		typeof config.authorize !== "function" ||
		types.isProxy(config.authorize) ||
		(config.authorizeEvents !== undefined &&
			(typeof config.authorizeEvents !== "function" ||
				types.isProxy(config.authorizeEvents)))
	)
		throw new TypeError("atomic_topic.invalid_options");
	const store = config.store as AtomicTopicStore;
	const now = config.now as () => number;
	const authorize = config.authorize as (claim: Claim) => boolean;
	const authorizeEvents =
		config.authorizeEvents as AtomicTopicPortOptions["authorizeEvents"];
	const journal = createAtomicDurableTopicJournalStore(store);
	const limits = DURABLE_TOPIC_REDUCER_LIMITS;
	async function mutation<T, Expected>(
		input: unknown,
		method:
			| "ensure-topic"
			| "publish"
			| "ensure-subscription"
			| "consume"
			| "ack"
			| "nack"
			| "compact",
		capture: (operation: DurableMessagingOperation) => {
			readonly payload: object;
			readonly expected: Expected;
		},
		receive: (value: unknown, expected: Expected) => T,
	): Promise<DurableMessagingOutcome<T>> {
		let operation: DurableMessagingOperation;
		try {
			operation = requestOperation(input);
		} catch (error) {
			if (permanentlyMalformedOperation(input))
				return { status: "rejected", code: "invalid-argument" };
			throw error;
		}
		try {
			const { payload, expected } = capture(operation);
			const request = new TextEncoder().encode(JSON.stringify(payload));
			const result = await runDurableTopicJournalWithStore(
				journal,
				{
					operation,
					scope: { tenant, instance },
					semanticDigest,
					method,
					request,
				},
				now,
				authorize,
				(state, timestamp, encoded) =>
					reduceDurableTopicWithDeclaredTopics(
						state,
						method,
						JSON.parse(Buffer.from(encoded, "base64").toString("utf8")),
						timestamp,
						topics,
					),
			);
			if (result.status !== "committed") return result;
			return {
				status: "committed",
				value: receive(JSON.parse(result.value), expected),
			};
		} catch {
			return { status: "unknown", operation };
		}
	}
	const port: DurableMessaging = Object.freeze({
		limits,
		ensureTopic: (input: Parameters<DurableMessaging["ensureTopic"]>[0]) =>
			mutation(
				input,
				"ensure-topic",
				(operation) => {
					const fields = record(input, ["operation", "topic"]);
					const target = text(fields.topic, limits.nameBytes);
					if (target !== topic)
						throw new TypeError("atomic_topic.topic_mismatch");
					return { payload: { operation, topic: target }, expected: target };
				},
				(value, expected) => {
					const fields = record(value, ["topic"]);
					if (fields.topic !== expected)
						throw new TypeError("atomic_topic.invalid_receipt");
					return { topic: expected };
				},
			),
		publish: (input: Parameters<DurableMessaging["publish"]>[0]) =>
			mutation(
				input,
				"publish",
				(operation) => {
					const fields = record(input, ["operation", "topic", "message"]);
					const target = text(fields.topic, limits.nameBytes);
					if (target !== topic)
						throw new TypeError("atomic_topic.topic_mismatch");
					const snapshot = message(fields.message, limits);
					return {
						payload: { operation, topic: target, message: snapshot },
						expected: snapshot.id,
					};
				},
				(value, expected) => {
					const fields = record(value, ["messageId", "sequence"]);
					if (fields.messageId !== expected)
						throw new TypeError("atomic_topic.invalid_receipt");
					return {
						messageId: expected,
						sequence: integer(fields.sequence, Number.MAX_SAFE_INTEGER, 1),
					};
				},
			),
		ensureSubscription: (
			input: Parameters<DurableMessaging["ensureSubscription"]>[0],
		) =>
			mutation(
				input,
				"ensure-subscription",
				(operation) => {
					const fields = record(input, ["operation", "subscription"]);
					const expected = subscription(fields.subscription, limits);
					if (
						expected.topic !== topic ||
						!apply(arrayIncludes, topics, [expected.deadLetterTopic])
					)
						throw new TypeError("atomic_topic.topic_mismatch");
					return { payload: { operation, subscription: expected }, expected };
				},
				(value, expected) => {
					const fields = record(value, [
						"subscription",
						"firstAvailableSequence",
						"historyTruncated",
					]);
					const actual = subscription(fields.subscription, limits);
					if (JSON.stringify(actual) !== JSON.stringify(expected))
						throw new TypeError("atomic_topic.invalid_receipt");
					const firstAvailableSequence = integer(
						fields.firstAvailableSequence,
						Number.MAX_SAFE_INTEGER,
						1,
					);
					if (
						typeof fields.historyTruncated !== "boolean" ||
						fields.historyTruncated !== firstAvailableSequence > 1
					)
						throw new TypeError("atomic_topic.invalid_receipt");
					return {
						subscription: actual,
						firstAvailableSequence,
						historyTruncated: fields.historyTruncated,
					};
				},
			),
		consume: (input: Parameters<DurableMessaging["consume"]>[0]) =>
			mutation(
				input,
				"consume",
				(operation) => {
					const fields = record(input, [
						"operation",
						"topic",
						"consumerGroup",
						"maxMessages",
						"visibilityTimeoutMs",
					]);
					const target = text(fields.topic, limits.nameBytes);
					if (target !== topic)
						throw new TypeError("atomic_topic.topic_mismatch");
					const group = text(fields.consumerGroup, limits.nameBytes);
					const count = integer(fields.maxMessages, limits.batchSize, 1);
					return {
						payload: {
							operation,
							topic: target,
							consumerGroup: group,
							maxMessages: count,
							visibilityTimeoutMs: integer(
								fields.visibilityTimeoutMs,
								limits.leaseMs,
								1,
							),
						},
						expected: { group, count },
					};
				},
				(value, expected) =>
					deliveries(value, topic, expected.group, expected.count, limits),
			),
		ack: (input: Parameters<DurableMessaging["ack"]>[0]) =>
			mutation(
				input,
				"ack",
				(operation) => {
					const fields = record(input, [
						"operation",
						"topic",
						"consumerGroup",
						"messageId",
						"sequence",
						"leaseId",
					]);
					const target = text(fields.topic, limits.nameBytes);
					if (target !== topic)
						throw new TypeError("atomic_topic.topic_mismatch");
					const messageId = text(fields.messageId, limits.nameBytes);
					const sequence = integer(fields.sequence, Number.MAX_SAFE_INTEGER, 1);
					return {
						payload: {
							operation,
							topic: target,
							consumerGroup: text(fields.consumerGroup, limits.nameBytes),
							messageId,
							sequence,
							leaseId: text(fields.leaseId, limits.nameBytes),
						},
						expected: { messageId, sequence },
					};
				},
				(value, expected) => {
					const fields = record(value, ["messageId", "sequence"]);
					if (
						fields.messageId !== expected.messageId ||
						fields.sequence !== expected.sequence
					)
						throw new TypeError("atomic_topic.invalid_receipt");
					return expected;
				},
			),
		nack: (input: Parameters<DurableMessaging["nack"]>[0]) =>
			mutation(
				input,
				"nack",
				(operation) => {
					const fields = record(input, [
						"operation",
						"topic",
						"consumerGroup",
						"messageId",
						"sequence",
						"leaseId",
						"reason",
					]);
					const target = text(fields.topic, limits.nameBytes);
					if (target !== topic)
						throw new TypeError("atomic_topic.topic_mismatch");
					const messageId = text(fields.messageId, limits.nameBytes);
					const sequence = integer(fields.sequence, Number.MAX_SAFE_INTEGER, 1);
					return {
						payload: {
							operation,
							topic: target,
							consumerGroup: text(fields.consumerGroup, limits.nameBytes),
							messageId,
							sequence,
							leaseId: text(fields.leaseId, limits.nameBytes),
							reason: text(fields.reason, limits.reasonBytes, true, true),
						},
						expected: { messageId, sequence },
					};
				},
				(value, expected) => {
					const fields = record(
						value,
						["messageId", "sequence", "disposition"],
						["deadLetterMessageId", "deadLetterSequence"],
					);
					if (
						fields.messageId !== expected.messageId ||
						fields.sequence !== expected.sequence
					)
						throw new TypeError("atomic_topic.invalid_receipt");
					if (fields.disposition === "released") {
						record(value, ["messageId", "sequence", "disposition"]);
						return { ...expected, disposition: "released" as const };
					}
					if (fields.disposition !== "dead-lettered")
						throw new TypeError("atomic_topic.invalid_receipt");
					const settled = record(value, [
						"messageId",
						"sequence",
						"disposition",
						"deadLetterMessageId",
						"deadLetterSequence",
					]);
					return {
						...expected,
						disposition: "dead-lettered" as const,
						deadLetterMessageId: text(
							settled.deadLetterMessageId,
							limits.nameBytes,
						),
						deadLetterSequence: integer(
							settled.deadLetterSequence,
							Number.MAX_SAFE_INTEGER,
							1,
						),
					};
				},
			),
		compact: (input: Parameters<DurableMessaging["compact"]>[0]) =>
			mutation(
				input,
				"compact",
				(operation) => {
					const fields = record(input, [
						"operation",
						"topic",
						"throughSequence",
					]);
					const target = text(fields.topic, limits.nameBytes);
					if (target !== topic)
						throw new TypeError("atomic_topic.topic_mismatch");
					const through = integer(fields.throughSequence);
					return {
						payload: { operation, topic: target, throughSequence: through },
						expected: through,
					};
				},
				(value, through) => {
					const fields = record(value, [
						"topic",
						"firstAvailableSequence",
						"removedMessages",
					]);
					const firstAvailableSequence = integer(
						fields.firstAvailableSequence,
						Number.MAX_SAFE_INTEGER,
						1,
					);
					const removedMessages = integer(
						fields.removedMessages,
						limits.retainedMessages,
					);
					if (
						fields.topic !== topic ||
						(removedMessages > 0 && firstAvailableSequence - 1 > through)
					)
						throw new TypeError("atomic_topic.invalid_receipt");
					return { topic, firstAvailableSequence, removedMessages };
				},
			),
		events: async (
			input: Parameters<DurableMessaging["events"]>[0],
		): ReturnType<DurableMessaging["events"]> => {
			if (authorizeEvents === undefined)
				return { status: "rejected", code: "unsupported" };
			let afterSequence: number;
			let limit: number;
			try {
				const fields = record(input, ["afterSequence", "limit"]);
				afterSequence = integer(fields.afterSequence);
				limit = integer(fields.limit, limits.eventPageSize, 1);
			} catch {
				return { status: "rejected", code: "invalid-argument" };
			}
			const claim = Object.freeze({
				tenant,
				instance,
				semanticDigest,
				topics,
				afterSequence,
				limit,
			});
			const allowed = () => {
				try {
					return synchronousResult(authorizeEvents(claim)) === true;
				} catch {
					return false;
				}
			};
			if (!allowed()) return { status: "rejected", code: "unavailable" };
			try {
				const result = await journal.transaction(
					{ tenant, instance },
					async (tx) => {
						const pins = await tx.semanticPins();
						if (pins.length > 1) throw new Error("atomic_topic.invalid_pin");
						if (pins.length === 0) {
							const occupied = await tx.occupied();
							if (occupied.length !== 1 || occupied[0]?.present !== 0)
								throw new Error("atomic_topic.unowned_state");
							await tx.insertSemanticPin(semanticDigest);
						} else if (pins[0]?.digest !== semanticDigest)
							throw new Error("atomic_topic.semantic_mismatch");
						const states = await tx.states();
						if (
							states.length > 1 ||
							(states.length === 1 && typeof states[0]?.value !== "string")
						)
							throw new Error("atomic_topic.invalid_state");
						const state = states[0]?.value as string | undefined;
						return readDurableTopicAudit(state, { afterSequence, limit });
					},
				);
				if (!allowed()) return { status: "rejected", code: "unavailable" };
				if (result.status === "rejected")
					return { status: "rejected", code: "invalid-argument" };
				if (
					result.status === "gap" &&
					result.firstAvailableSequence !== undefined &&
					result.latestSequence !== undefined
				)
					return {
						status: "gap",
						firstAvailableSequence: result.firstAvailableSequence,
						latestSequence: result.latestSequence,
					};
				if (
					result.status !== "ok" ||
					result.events === undefined ||
					result.firstAvailableSequence === undefined ||
					result.nextAfterSequence === undefined ||
					result.hasMore === undefined
				)
					throw new Error("atomic_topic.invalid_events");
				return {
					status: "ok",
					events: result.events,
					firstAvailableSequence: result.firstAvailableSequence,
					nextAfterSequence: result.nextAfterSequence,
					hasMore: result.hasMore,
				};
			} catch {
				return { status: "rejected", code: "unavailable" };
			}
		},
	});
	identities.set(
		port,
		Object.freeze({ store, tenant, instance, semanticDigest, topic, topics }),
	);
	return port;
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-runtime-typeof */

export function createAtomicTopicBusPort(
	options: AtomicTopicPortOptions,
): DurableMessaging {
	const primary = createAtomicTopicPort(options);
	const identity = inspectAtomicTopicPort(primary);
	if (identity === undefined) throw new TypeError("atomic_topic.invalid_port");
	const ports: { readonly topic: string; readonly port: DurableMessaging }[] = [
		{ topic: identity.topic, port: primary },
	];
	for (let index = 0; index < identity.topics.length; index++) {
		const topic = identity.topics[index];
		if (topic === undefined) throw new TypeError("atomic_topic.invalid_port");
		if (topic === identity.topic) continue;
		const additionalTopics: string[] = [];
		for (let position = 0; position < identity.topics.length; position++) {
			const other = identity.topics[position];
			if (other !== undefined && other !== topic)
				additionalTopics[additionalTopics.length] = other;
		}
		ports[ports.length] = {
			topic,
			port: createAtomicTopicPort({
				...options,
				topic,
				additionalTopics,
			}),
		};
	}
	const select = (
		input: { readonly operation: DurableMessagingOperation },
		subscription = false,
	): DurableMessaging => {
		try {
			if (types.isProxy(input)) return primary;
			const source = subscription
				? Object.getOwnPropertyDescriptor(input, "subscription")?.value
				: input;
			if (types.isProxy(source)) return primary;
			const topic = Object.getOwnPropertyDescriptor(source, "topic");
			if (topic === undefined || !Object.hasOwn(topic, "value")) return primary;
			for (let index = 0; index < ports.length; index++) {
				const selected = ports[index];
				if (selected !== undefined && selected.topic === topic.value)
					return selected.port;
			}
			return primary;
		} catch {
			return primary;
		}
	};
	const bus: DurableMessaging = {
		limits: primary.limits,
		ensureTopic: (input) => select(input).ensureTopic(input),
		ensureSubscription: (input) =>
			select(input, true).ensureSubscription(input),
		publish: (input) => select(input).publish(input),
		consume: (input) => select(input).consume(input),
		ack: (input) => select(input).ack(input),
		nack: (input) => select(input).nack(input),
		compact: (input) => select(input).compact(input),
		events: (input) => primary.events(input),
	};
	Object.freeze(bus);
	busIdentities.set(bus, identity);
	return bus;
}

export function inspectAtomicTopicBusPort(
	value: DurableMessaging,
): AtomicTopicPortIdentity | undefined {
	return types.isProxy(value) ? undefined : busIdentities.get(value);
}

export type AtomicTopicPublishInput = Omit<
	Parameters<DurableMessaging["publish"]>[0],
	"topic"
>;
export function snapshotAtomicTopicPublish(
	input: AtomicTopicPublishInput,
	topic: string,
): Parameters<DurableMessaging["publish"]>[0] {
	const operation = requestOperation(input);
	const fields = record(input, ["operation", "message"]);
	const snapshot = message(fields.message, DURABLE_TOPIC_REDUCER_LIMITS);
	return {
		operation,
		topic: text(topic, DURABLE_TOPIC_REDUCER_LIMITS.nameBytes),
		message: {
			...snapshot,
			payload: new Uint8Array(Buffer.from(snapshot.payload, "base64")),
		},
	};
}

export type AtomicTopicSubscriptionInput = {
	readonly operation: DurableMessagingOperation;
	readonly subscription: Omit<
		Parameters<DurableMessaging["ensureSubscription"]>[0]["subscription"],
		"topic"
	>;
};

const freezeTopicSnapshot = Object.freeze;

export function snapshotAtomicTopicSubscription(
	input: AtomicTopicSubscriptionInput,
	topic: string,
): Parameters<DurableMessaging["ensureSubscription"]>[0] {
	const operation = requestOperation(input);
	const fields = record(input, ["operation", "subscription"]);
	const selected = record(fields.subscription, [
		"consumerGroup",
		"deadLetterTopic",
		"maxDeliveryAttempts",
		"startAt",
	]);
	return freezeTopicSnapshot({
		operation: freezeTopicSnapshot(operation),
		subscription: freezeTopicSnapshot(
			subscription({ ...selected, topic }, DURABLE_TOPIC_REDUCER_LIMITS),
		),
	});
}

export type AtomicTopicConsumeInput = Omit<
	Parameters<DurableMessaging["consume"]>[0],
	"topic"
>;

export function snapshotAtomicTopicConsume(
	input: AtomicTopicConsumeInput,
	topic: string,
): Parameters<DurableMessaging["consume"]>[0] {
	const operation = requestOperation(input);
	const fields = record(input, [
		"operation",
		"consumerGroup",
		"maxMessages",
		"visibilityTimeoutMs",
	]);
	const limits = DURABLE_TOPIC_REDUCER_LIMITS;
	return freezeTopicSnapshot({
		operation: freezeTopicSnapshot(operation),
		topic: text(topic, limits.nameBytes),
		consumerGroup: text(fields.consumerGroup, limits.nameBytes),
		maxMessages: integer(fields.maxMessages, limits.batchSize, 1),
		visibilityTimeoutMs: integer(fields.visibilityTimeoutMs, limits.leaseMs, 1),
	});
}

export type AtomicTopicAckInput = Omit<
	Parameters<DurableMessaging["ack"]>[0],
	"topic"
>;

export function snapshotAtomicTopicAck(
	input: AtomicTopicAckInput,
	topic: string,
): Parameters<DurableMessaging["ack"]>[0] {
	const operation = requestOperation(input);
	const fields = record(input, [
		"operation",
		"consumerGroup",
		"messageId",
		"sequence",
		"leaseId",
	]);
	const limits = DURABLE_TOPIC_REDUCER_LIMITS;
	return freezeTopicSnapshot({
		operation: freezeTopicSnapshot(operation),
		topic: text(topic, limits.nameBytes),
		consumerGroup: text(fields.consumerGroup, limits.nameBytes),
		messageId: text(fields.messageId, limits.nameBytes),
		sequence: integer(fields.sequence, Number.MAX_SAFE_INTEGER, 1),
		leaseId: text(fields.leaseId, limits.nameBytes),
	});
}

export type AtomicTopicNackInput = Omit<
	Parameters<DurableMessaging["nack"]>[0],
	"topic"
>;

export function snapshotAtomicTopicNack(
	input: AtomicTopicNackInput,
	topic: string,
): Parameters<DurableMessaging["nack"]>[0] {
	const operation = requestOperation(input);
	const fields = record(input, [
		"operation",
		"consumerGroup",
		"messageId",
		"sequence",
		"leaseId",
		"reason",
	]);
	const limits = DURABLE_TOPIC_REDUCER_LIMITS;
	return freezeTopicSnapshot({
		operation: freezeTopicSnapshot(operation),
		topic: text(topic, limits.nameBytes),
		consumerGroup: text(fields.consumerGroup, limits.nameBytes),
		messageId: text(fields.messageId, limits.nameBytes),
		sequence: integer(fields.sequence, Number.MAX_SAFE_INTEGER, 1),
		leaseId: text(fields.leaseId, limits.nameBytes),
		reason: text(fields.reason, limits.reasonBytes, true, true),
	});
}
