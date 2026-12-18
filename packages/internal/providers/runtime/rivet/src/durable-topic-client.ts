import { performance } from "node:perf_hooks";
import { types } from "node:util";
import {
	DURABLE_MESSAGING_LIMITS,
	type DurableMessaging,
	type DurableMessagingEvent,
	type DurableMessagingLimits,
	type DurableMessagingMessage,
	type DurableMessagingOperation,
	type DurableMessagingOutcome,
	type DurableMessagingRejectionCode,
	type DurableMessagingSubscription,
} from "@hobo/core";
import { createDurableTopicCodec } from "@hobo/runtime-core/durable-topic-codec";

const intrinsicApply = Reflect.apply;
const intrinsicWeakGet = WeakMap.prototype.get;
const intrinsicWeakSet = WeakMap.prototype.set;

function readPrivate<K extends object, V>(
	table: WeakMap<K, V>,
	key: K,
): V | undefined {
	return intrinsicApply(intrinsicWeakGet, table, [key]) as V | undefined;
}
function writePrivate<K extends object, V>(
	table: WeakMap<K, V>,
	key: K,
	value: V,
): void {
	intrinsicApply(intrinsicWeakSet, table, [key, value]);
}

const MAX_REQUEST_BYTES = 131_072;
const MAX_RESPONSE_BYTES = 262_144;
const MAX_RESPONSE_CHUNKS = 4_096;
const encoder = new TextEncoder();
const decoder = new TextDecoder("utf-8", { fatal: true });
const METHODS = [
	"ensure-topic",
	"ensure-subscription",
	"publish",
	"consume",
	"ack",
	"nack",
	"compact",
	"events",
	"read-log",
] as const;
type TopicMethod = (typeof METHODS)[number];

export interface RivetDurableTopicCapabilities {
	readonly topicCreation: boolean;
	readonly publish: boolean;
	readonly readRetainedLog: boolean;
	readonly compaction: boolean;
	readonly auditEvents: boolean;
	readonly consumerGroups: boolean;
	readonly leases: boolean;
	readonly acknowledgement: boolean;
	readonly deadLetter: boolean;
}

export interface RivetDurableTopicClientBinding {
	readonly actorName: string;
	readonly actorKey: readonly string[];
	readonly tenant: string;
	readonly instance: string;
	readonly semanticDigest: string;
	readonly limits: DurableMessagingLimits;
	readonly actorCapabilities: RivetDurableTopicCapabilities;
}

export interface RivetDurableTopicRequest {
	readonly actorName: string;
	readonly actorKey: readonly string[];
	readonly tenant: string;
	readonly instance: string;
	readonly semanticDigest: string;
	readonly limits: DurableMessagingLimits;
	readonly actorCapabilities: RivetDurableTopicCapabilities;
	readonly method: TopicMethod;
	readonly operation?: DurableMessagingOperation;
	readonly requestBase64: string;
}

export interface RivetDurableTopicMetadataGrant {
	readonly revoke: () => void;
}
const metadataGrants = new WeakMap<object, { active: boolean }>();
export function createRivetDurableTopicMetadataGrant(): RivetDurableTopicMetadataGrant {
	const state = { active: true };
	const grant = Object.freeze({
		revoke: () => {
			state.active = false;
		},
	});
	writePrivate(metadataGrants, grant, state);
	return grant;
}

export interface RivetDurableTopicTransportClaim {
	readonly phase: "dispatch" | "disclose";
	readonly binding: RivetDurableTopicClientBinding;
	readonly request: RivetDurableTopicRequest;
	readonly fetch: (path: string, init: RequestInit) => Promise<Response>;
	readonly maxRequestBytes: number;
	readonly maxResponseBytes: number;
	readonly maxChunkBytes: number;
	readonly maxResponseChunks: number;
	readonly responseBase64?: string;
}

export interface RivetDurableTopicLogMessage extends DurableMessagingMessage {
	readonly topic: string;
	readonly sequence: number;
}
export type RivetDurableTopicLogOutcome =
	| {
			readonly status: "ok";
			readonly messages: readonly RivetDurableTopicLogMessage[];
			readonly firstAvailableSequence: number;
			readonly nextAfterSequence: number;
			readonly hasMore: boolean;
	  }
	| {
			readonly status: "gap";
			readonly firstAvailableSequence: number;
			readonly latestSequence: number;
	  }
	| {
			readonly status: "rejected";
			readonly code: DurableMessagingRejectionCode;
	  };

export interface RivetDurableTopicClient extends DurableMessaging {
	readonly actorCapabilities: RivetDurableTopicCapabilities;
	readRetainedLog(input: {
		readonly topic: string;
		readonly afterSequence: number;
		readonly limit: number;
	}): Promise<RivetDurableTopicLogOutcome>;
}

export interface RivetDurableTopicClientOptions {
	readonly binding: RivetDurableTopicClientBinding;
	readonly verifyTransport: (
		claim: RivetDurableTopicTransportClaim,
	) => Promise<boolean> | boolean;
	readonly metadataGrant: RivetDurableTopicMetadataGrant;
	readonly authorize: (
		request: RivetDurableTopicRequest,
	) =>
		| Promise<Readonly<Record<string, string>>>
		| Readonly<Record<string, string>>;
	readonly revalidate: (
		request: RivetDurableTopicRequest & { readonly responseBase64: string },
	) => Promise<boolean> | boolean;
	readonly fetch: (path: string, init: RequestInit) => Promise<Response>;
	readonly timeoutMs?: number;
	readonly maxInFlight?: number;
}

interface ClientConstruction {
	readonly binding: RivetDurableTopicClientBinding;
	readonly metadataGrant: RivetDurableTopicMetadataGrant;
	readonly metadata: { readonly active: boolean };
	readonly verifyTransport: RivetDurableTopicClientOptions["verifyTransport"];
	readonly authorize: RivetDurableTopicClientOptions["authorize"];
	readonly revalidate: RivetDurableTopicClientOptions["revalidate"];
	readonly fetch: RivetDurableTopicClientOptions["fetch"];
	readonly timeoutMs: number;
	readonly maxInFlight: number;
}
const clientConstructions = new WeakMap<object, ClientConstruction>();

/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type -- SAFETY: each input is validated and bounded before use or disclosure. */
function invalid(): never {
	throw new TypeError("rivet_topic.invalid_boundary_value");
}
const {
	record,
	array,
	text,
	integer,
	bytes,
	operation,
	requestOperation,
	message,
	permanentlyMalformedOperation,
	subscription,
	decodedMessage,
	deliveries,
} = createDurableTopicCodec(invalid);
type InvalidSnapshot =
	| readonly ["null"]
	| readonly ["boolean", boolean]
	| readonly ["number" | "string" | "bytes", string]
	| readonly ["array", readonly InvalidSnapshot[]]
	| readonly ["object", readonly (readonly [string, InvalidSnapshot])[]];
type InvalidEnvelope = {
	readonly operation: DurableMessagingOperation;
	readonly __hobo_invalid_request: InvalidSnapshot;
};

function wireFallback(
	input: unknown,
	op: DurableMessagingOperation,
): InvalidEnvelope {
	const budget = { nodes: 2_048, bytes: MAX_REQUEST_BYTES };
	const ancestors = new Set<object>();
	const capture = (value: unknown, depth: number): InvalidSnapshot => {
		if (--budget.nodes < 0 || depth > 32) return invalid();
		if (value === null) return ["null"];
		if (typeof value === "boolean") return ["boolean", value];
		if (typeof value === "number") {
			if (!Number.isFinite(value)) return invalid();
			return ["number", Object.is(value, -0) ? "-0" : String(value)];
		}
		if (typeof value === "string") {
			if (value.length > MAX_REQUEST_BYTES) return invalid();
			budget.bytes -= Buffer.byteLength(value, "utf8");
			if (budget.bytes < 0) return invalid();
			return ["string", value];
		}
		if (
			typeof value !== "object" ||
			types.isProxy(value) ||
			ancestors.has(value)
		)
			return invalid();
		if (types.isUint8Array(value)) {
			const data = bytes(value, MAX_REQUEST_BYTES);
			budget.bytes -= data.length;
			if (budget.bytes < 0) return invalid();
			return ["bytes", Buffer.from(data).toString("base64")];
		}
		ancestors.add(value);
		try {
			if (Array.isArray(value))
				return [
					"array",
					array(value, 1024).map((entry) => capture(entry, depth + 1)),
				];
			const prototype = Object.getPrototypeOf(value);
			if (prototype !== Object.prototype && prototype !== null)
				return invalid();
			const keys = Reflect.ownKeys(value);
			if (keys.length > 256 || keys.some((key) => typeof key !== "string"))
				return invalid();
			const names = (keys as string[]).sort();
			const entries: Array<readonly [string, InvalidSnapshot]> = [];
			for (const key of names) {
				if (key.length > 1024) return invalid();
				budget.bytes -= Buffer.byteLength(key, "utf8");
				if (budget.bytes < 0) return invalid();
				const descriptor = Object.getOwnPropertyDescriptor(value, key);
				if (
					descriptor === undefined ||
					!Object.hasOwn(descriptor, "value") ||
					!descriptor.enumerable
				)
					return invalid();
				entries.push([key, capture(descriptor.value, depth + 1)]);
			}
			return ["object", entries];
		} finally {
			ancestors.delete(value);
		}
	};
	return { operation: op, __hobo_invalid_request: capture(input, 0) };
}

function limits(value: unknown): DurableMessagingLimits {
	const fields = record(value, Object.keys(DURABLE_MESSAGING_LIMITS));
	const cap: DurableMessagingLimits = Object.freeze({
		nameBytes: integer(fields.nameBytes, DURABLE_MESSAGING_LIMITS.nameBytes, 1),
		reasonBytes: integer(
			fields.reasonBytes,
			DURABLE_MESSAGING_LIMITS.reasonBytes,
			1,
		),
		payloadBytes: integer(
			fields.payloadBytes,
			DURABLE_MESSAGING_LIMITS.payloadBytes,
			1,
		),
		attributeCount: integer(
			fields.attributeCount,
			DURABLE_MESSAGING_LIMITS.attributeCount,
			1,
		),
		attributeBytes: integer(
			fields.attributeBytes,
			DURABLE_MESSAGING_LIMITS.attributeBytes,
			1,
		),
		batchSize: integer(fields.batchSize, DURABLE_MESSAGING_LIMITS.batchSize, 1),
		leaseMs: integer(fields.leaseMs, DURABLE_MESSAGING_LIMITS.leaseMs, 1),
		operationWindowMs: integer(
			fields.operationWindowMs,
			DURABLE_MESSAGING_LIMITS.operationWindowMs,
			1,
		),
		deliveryAttempts: integer(
			fields.deliveryAttempts,
			DURABLE_MESSAGING_LIMITS.deliveryAttempts,
			1,
		),
		retainedMessages: integer(
			fields.retainedMessages,
			DURABLE_MESSAGING_LIMITS.retainedMessages,
			1,
		),
		retainedReceipts: integer(
			fields.retainedReceipts,
			DURABLE_MESSAGING_LIMITS.retainedReceipts,
			1,
		),
		retainedEvents: integer(
			fields.retainedEvents,
			DURABLE_MESSAGING_LIMITS.retainedEvents,
			1,
		),
		topics: integer(fields.topics, DURABLE_MESSAGING_LIMITS.topics, 1),
		subscriptions: integer(
			fields.subscriptions,
			DURABLE_MESSAGING_LIMITS.subscriptions,
			1,
		),
		eventPageSize: integer(
			fields.eventPageSize,
			DURABLE_MESSAGING_LIMITS.eventPageSize,
			1,
		),
	});
	const payload = 4 * Math.ceil(cap.payloadBytes / 3);
	const request =
		payload +
		6 * cap.attributeBytes +
		6 * cap.reasonBytes +
		12 * cap.nameBytes +
		8192;
	const delivery =
		cap.batchSize *
			(payload +
				6 * cap.attributeBytes +
				6 * cap.reasonBytes +
				2 * 8 * cap.nameBytes +
				4096) +
		8192;
	const events = cap.eventPageSize * (2 * 3 * cap.nameBytes + 512) + 8192;
	if (
		request > MAX_REQUEST_BYTES ||
		delivery > MAX_RESPONSE_BYTES ||
		events > MAX_RESPONSE_BYTES
	)
		return invalid();
	return cap;
}
function canonical(
	value: unknown,
	budget = { nodes: 100_000 },
	depth = 0,
): string {
	if (--budget.nodes < 0 || depth > 32) return invalid();
	if (value === null || typeof value === "boolean" || typeof value === "string")
		return JSON.stringify(value);
	if (typeof value === "number") {
		if (!Number.isFinite(value)) return invalid();
		return JSON.stringify(value);
	}
	if (typeof value !== "object" || types.isProxy(value)) return invalid();
	if (Array.isArray(value))
		return `[${array(value, 100_000)
			.map((entry) => canonical(entry, budget, depth + 1))
			.join(",")}]`;
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) return invalid();
	const keys = Reflect.ownKeys(value);
	if (keys.length > 100_000 || keys.some((key) => typeof key !== "string"))
		return invalid();
	const names = (keys as string[]).sort();
	return `{${names
		.map((key) => {
			const descriptor = Object.getOwnPropertyDescriptor(value, key);
			if (
				descriptor === undefined ||
				!Object.hasOwn(descriptor, "value") ||
				!descriptor.enumerable
			)
				return invalid();
			return `${JSON.stringify(key)}:${canonical(descriptor.value, budget, depth + 1)}`;
		})
		.join(",")}}`;
}
const rejectionCodes: readonly DurableMessagingRejectionCode[] = [
	"invalid-argument",
	"unauthorized",
	"not-found",
	"unsupported",
	"operation-conflict",
	"message-conflict",
	"subscription-conflict",
	"retention-blocked",
	"lease-lost",
	"capacity-exceeded",
	"unavailable",
];
function rejection(value: unknown): DurableMessagingRejectionCode {
	for (const code of rejectionCodes) if (value === code) return code;
	return invalid();
}
function outcome<T>(
	value: unknown,
	op: DurableMessagingOperation,
	committed: (value: unknown) => T,
): DurableMessagingOutcome<T> {
	const d = record(value, ["status"], ["value", "code", "operation"]);
	if (d.status === "committed") {
		const x = record(value, ["status", "value"]);
		return { status: "committed", value: committed(x.value) };
	}
	if (d.status === "rejected") {
		const x = record(value, ["status", "code"]);
		return { status: "rejected", code: rejection(x.code) };
	}
	if (d.status === "unknown" || d.status === "expired") {
		const x = record(value, ["status", "operation"]);
		const echoed = operation(x.operation);
		if (echoed.id !== op.id || echoed.expiresAtMs !== op.expiresAtMs)
			return invalid();
		return { status: d.status, operation: op };
	}
	return invalid();
}
type MutableMessagingEvent = {
	-readonly [P in keyof DurableMessagingEvent]: DurableMessagingEvent[P];
};
function audit(
	value: unknown,
	after: number,
	maximum: number,
	cap: DurableMessagingLimits,
): Awaited<ReturnType<DurableMessaging["events"]>> {
	const base = record(
		value,
		["status"],
		[
			"events",
			"firstAvailableSequence",
			"nextAfterSequence",
			"hasMore",
			"latestSequence",
			"code",
		],
	);
	if (base.status === "rejected") {
		const d = record(value, ["status", "code"]);
		return { status: "rejected", code: rejection(d.code) };
	}
	if (base.status === "gap") {
		const d = record(value, [
			"status",
			"firstAvailableSequence",
			"latestSequence",
		]);
		const first = integer(d.firstAvailableSequence, Number.MAX_SAFE_INTEGER, 1);
		const latest = integer(d.latestSequence);
		if (after >= first - 1 || latest < first - 1) return invalid();
		return {
			status: "gap",
			firstAvailableSequence: first,
			latestSequence: latest,
		};
	}
	if (base.status !== "ok") return invalid();
	const d = record(value, [
		"status",
		"events",
		"firstAvailableSequence",
		"nextAfterSequence",
		"hasMore",
	]);
	const first = integer(d.firstAvailableSequence, Number.MAX_SAFE_INTEGER, 1);
	const next = integer(d.nextAfterSequence);
	if (typeof d.hasMore !== "boolean" || after < first - 1) return invalid();
	const kinds = [
		"topic-created",
		"subscription-created",
		"published",
		"leased",
		"acknowledged",
		"released",
		"dead-lettered",
		"compacted",
	] as const;
	const events = array(d.events, maximum).map((item, index) => {
		const event = record(
			item,
			["sequence", "kind", "topic"],
			["messageId", "consumerGroup"],
		);
		const sequence = integer(event.sequence, Number.MAX_SAFE_INTEGER, 1);
		const kind = kinds.find((candidate) => candidate === event.kind);
		if (kind === undefined || sequence !== after + index + 1) return invalid();
		const captured: MutableMessagingEvent = {
			sequence,
			kind,
			topic: text(event.topic, cap.nameBytes),
		};
		if (event.messageId !== undefined)
			captured.messageId = text(event.messageId, cap.nameBytes);
		if (event.consumerGroup !== undefined)
			captured.consumerGroup = text(event.consumerGroup, cap.nameBytes);
		return captured;
	});
	if (next !== after + events.length || (events.length === 0 && d.hasMore))
		return invalid();
	return {
		status: "ok",
		firstAvailableSequence: first,
		nextAfterSequence: next,
		hasMore: d.hasMore,
		events,
	};
}
function capabilities(value: unknown): RivetDurableTopicCapabilities {
	const keys = [
		"topicCreation",
		"publish",
		"readRetainedLog",
		"compaction",
		"auditEvents",
		"consumerGroups",
		"leases",
		"acknowledgement",
		"deadLetter",
	] as const;
	const data = record(value, keys);
	const flag = (key: (typeof keys)[number]) => {
		if (typeof data[key] !== "boolean") return invalid();
		return data[key];
	};
	return Object.freeze({
		topicCreation: flag("topicCreation"),
		publish: flag("publish"),
		readRetainedLog: flag("readRetainedLog"),
		compaction: flag("compaction"),
		auditEvents: flag("auditEvents"),
		consumerGroups: flag("consumerGroups"),
		leases: flag("leases"),
		acknowledgement: flag("acknowledgement"),
		deadLetter: flag("deadLetter"),
	});
}
function retainedLog(
	value: unknown,
	topic: string,
	after: number,
	maximum: number,
	cap: DurableMessagingLimits,
): RivetDurableTopicLogOutcome {
	const base = record(
		value,
		["status"],
		[
			"messages",
			"firstAvailableSequence",
			"nextAfterSequence",
			"hasMore",
			"latestSequence",
			"code",
		],
	);
	if (base.status === "rejected") {
		const d = record(value, ["status", "code"]);
		return { status: "rejected", code: rejection(d.code) };
	}
	if (base.status === "gap") {
		const d = record(value, [
			"status",
			"firstAvailableSequence",
			"latestSequence",
		]);
		const first = integer(d.firstAvailableSequence, Number.MAX_SAFE_INTEGER, 1);
		const latest = integer(d.latestSequence);
		if (after >= first - 1 || latest < first - 1) return invalid();
		return {
			status: "gap",
			firstAvailableSequence: first,
			latestSequence: latest,
		};
	}
	if (base.status !== "ok") return invalid();
	const d = record(value, [
		"status",
		"messages",
		"firstAvailableSequence",
		"nextAfterSequence",
		"hasMore",
	]);
	const first = integer(d.firstAvailableSequence, Number.MAX_SAFE_INTEGER, 1);
	const next = integer(d.nextAfterSequence);
	if (typeof d.hasMore !== "boolean" || after < first - 1) return invalid();
	const ids = new Set<string>();
	const messages = array(d.messages, maximum).map((item, index) => {
		const row = record(item, [
			"topic",
			"sequence",
			"id",
			"subject",
			"payload",
			"attributes",
		]);
		const sequence = integer(row.sequence, Number.MAX_SAFE_INTEGER, 1);
		if (row.topic !== topic || sequence !== after + index + 1) return invalid();
		const message = decodedMessage(
			{
				id: row.id,
				subject: row.subject,
				payload: row.payload,
				attributes: row.attributes,
			},
			cap,
		);
		if (ids.has(message.id)) return invalid();
		ids.add(message.id);
		return { ...message, topic, sequence };
	});
	if (next !== after + messages.length || (messages.length === 0 && d.hasMore))
		return invalid();
	return {
		status: "ok",
		messages,
		firstAvailableSequence: first,
		nextAfterSequence: next,
		hasMore: d.hasMore,
	};
}

function binding(value: unknown): RivetDurableTopicClientBinding {
	const d = record(value, [
		"actorName",
		"actorKey",
		"tenant",
		"instance",
		"semanticDigest",
		"limits",
		"actorCapabilities",
	]);
	const actorKey = array(d.actorKey, 16).map((key) => text(key, 128));
	if (actorKey.length === 0) return invalid();
	const semanticDigest = text(d.semanticDigest, 71);
	if (!/^sha256:[a-f0-9]{64}$/u.test(semanticDigest)) return invalid();
	return Object.freeze({
		actorName: text(d.actorName, 128),
		actorKey: Object.freeze(actorKey),
		tenant: text(d.tenant, 128),
		instance: text(d.instance, 128),
		semanticDigest,
		limits: limits(d.limits),
		actorCapabilities: capabilities(d.actorCapabilities),
	});
}
function headers(value: unknown): Headers {
	if (
		typeof value !== "object" ||
		value === null ||
		types.isProxy(value) ||
		Array.isArray(value)
	)
		return invalid();
	const proto = Object.getPrototypeOf(value);
	if (proto !== Object.prototype && proto !== null) return invalid();
	const keys = Reflect.ownKeys(value);
	if (keys.length > 32) return invalid();
	const output = new Headers({ "content-type": "application/json" });
	let length = 0;
	for (const key of keys) {
		if (
			typeof key !== "string" ||
			!/^[a-z0-9-]{1,100}$/u.test(key) ||
			[
				"host",
				"content-length",
				"content-type",
				"connection",
				"transfer-encoding",
			].includes(key)
		)
			return invalid();
		const field = Object.getOwnPropertyDescriptor(value, key);
		if (
			field === undefined ||
			!Object.hasOwn(field, "value") ||
			!field.enumerable
		)
			return invalid();
		const val = text(field.value, 4096, false);
		length += key.length + val.length;
		if (length > 8192) return invalid();
		output.set(key, val);
	}
	return output;
}
async function cancelResponse(response: Response): Promise<void> {
	try {
		if (
			typeof response !== "object" ||
			response === null ||
			types.isProxy(response) ||
			!(response instanceof Response)
		)
			return;
		const getter = Object.getOwnPropertyDescriptor(
			Response.prototype,
			"body",
		)?.get;
		if (getter === undefined) return;
		const stream: ReadableStream<Uint8Array> | null = getter.call(response);
		if (stream !== null) await stream.cancel();
	} catch {}
}
async function responseBytes(
	response: Response,
	alive: () => boolean,
	signal: AbortSignal,
): Promise<Uint8Array> {
	if (
		typeof response !== "object" ||
		response === null ||
		types.isProxy(response) ||
		!(response instanceof Response)
	)
		return invalid();
	const status = Object.getOwnPropertyDescriptor(
		Response.prototype,
		"status",
	)?.get;
	const body = Object.getOwnPropertyDescriptor(Response.prototype, "body")?.get;
	if (status === undefined || body === undefined) return invalid();
	const stream: ReadableStream<Uint8Array> | null = body.call(response);
	if (stream === null) return invalid();
	const reader = stream.getReader();
	let cancellation: Promise<void> | undefined;
	const cancel = (): Promise<void> => {
		if (cancellation === undefined) {
			try {
				cancellation = reader.cancel().catch(() => {});
			} catch {
				cancellation = Promise.resolve();
			}
		}
		return cancellation;
	};
	const abort = () => {
		void cancel();
	};
	signal.addEventListener("abort", abort, { once: true });
	const chunks: Uint8Array[] = [];
	let size = 0;
	let complete = false;
	try {
		if (status.call(response) !== 200) return invalid();
		for (let count = 0; count <= MAX_RESPONSE_CHUNKS; count++) {
			if (!alive()) return invalid();
			const next = await reader.read();
			if (!alive()) return invalid();
			if (next.done) {
				complete = true;
				break;
			}
			if (count === MAX_RESPONSE_CHUNKS) return invalid();
			const chunk = bytes(next.value, MAX_RESPONSE_BYTES);
			size += chunk.length;
			if (size > MAX_RESPONSE_BYTES) return invalid();
			chunks.push(chunk);
		}
		if (!complete) return invalid();
	} finally {
		signal.removeEventListener("abort", abort);
		if (!complete || cancellation !== undefined) await cancel();
		reader.releaseLock();
	}
	const result = new Uint8Array(size);
	let offset = 0;
	for (const chunk of chunks) {
		result.set(chunk, offset);
		offset += chunk.length;
	}
	return result;
}

export function isRivetDurableTopicClientFor(
	client: unknown,
	expected: { readonly actorName: string; readonly semanticDigest: string },
): boolean {
	try {
		if (typeof client !== "object" || client === null || types.isProxy(client))
			return false;
		const captured = readPrivate(clientConstructions, client);
		const identity = record(expected, ["actorName", "semanticDigest"]);
		if (captured === undefined || !captured.metadata.active) return false;
		return (
			identity.actorName === captured.binding.actorName &&
			identity.semanticDigest === captured.binding.semanticDigest
		);
	} catch {
		return false;
	}
}

export function isRivetDurableTopicClientBoundTo(
	client: unknown,
	expected: RivetDurableTopicClientOptions,
): boolean {
	try {
		if (typeof client !== "object" || client === null || types.isProxy(client))
			return false;
		const captured = readPrivate(clientConstructions, client);
		if (captured === undefined || !captured.metadata.active) return false;
		const settings = record(
			expected,
			[
				"binding",
				"metadataGrant",
				"verifyTransport",
				"authorize",
				"revalidate",
				"fetch",
			],
			["timeoutMs", "maxInFlight"],
		);
		const timeoutMs =
			settings.timeoutMs === undefined
				? 30_000
				: integer(settings.timeoutMs, 300_000, 1);
		const maxInFlight =
			settings.maxInFlight === undefined
				? 128
				: integer(settings.maxInFlight, 128, 1);
		return (
			settings.metadataGrant === captured.metadataGrant &&
			settings.verifyTransport === captured.verifyTransport &&
			settings.authorize === captured.authorize &&
			settings.revalidate === captured.revalidate &&
			settings.fetch === captured.fetch &&
			timeoutMs === captured.timeoutMs &&
			maxInFlight === captured.maxInFlight &&
			canonical(binding(settings.binding)) === canonical(captured.binding)
		);
	} catch {
		return false;
	}
}

export function createRivetDurableTopicClient(
	options: RivetDurableTopicClientOptions,
): RivetDurableTopicClient {
	const settings = record(
		options,
		[
			"binding",
			"metadataGrant",
			"verifyTransport",
			"authorize",
			"revalidate",
			"fetch",
		],
		["timeoutMs", "maxInFlight"],
	);
	if (
		typeof settings.verifyTransport !== "function" ||
		types.isProxy(settings.verifyTransport) ||
		typeof settings.authorize !== "function" ||
		types.isProxy(settings.authorize) ||
		typeof settings.revalidate !== "function" ||
		types.isProxy(settings.revalidate) ||
		typeof settings.fetch !== "function" ||
		types.isProxy(settings.fetch)
	)
		return invalid();
	const scope = binding(settings.binding);
	if (
		typeof settings.metadataGrant !== "object" ||
		settings.metadataGrant === null ||
		types.isProxy(settings.metadataGrant)
	)
		return invalid();
	const metadata = readPrivate(metadataGrants, settings.metadataGrant);
	if (metadata === undefined) return invalid();
	const timeoutMs =
		settings.timeoutMs === undefined
			? 30_000
			: integer(settings.timeoutMs, 300_000, 1);
	const maxInFlight =
		settings.maxInFlight === undefined
			? 128
			: integer(settings.maxInFlight, 128, 1);
	// SAFETY: the own data callback was checked and is supplied by the trusted host.
	const verifyTransport =
		settings.verifyTransport as RivetDurableTopicClientOptions["verifyTransport"];
	// SAFETY: the own data callback was checked and is supplied by the trusted host.
	const authorize =
		settings.authorize as RivetDurableTopicClientOptions["authorize"];
	// SAFETY: the callback is checked above and is supplied by the trusted host.
	const revalidate =
		settings.revalidate as RivetDurableTopicClientOptions["revalidate"];
	// SAFETY: the callback is checked above and is supplied by the trusted host.
	const fetch = settings.fetch as RivetDurableTopicClientOptions["fetch"];
	let active = 0;
	const bounded = async <T>(
		run: (alive: () => boolean, signal: AbortSignal) => Promise<T>,
	): Promise<T> => {
		if (active >= maxInFlight) throw new Error("rivet_topic.capacity");
		active++;
		const controller = new AbortController();
		const deadline = performance.now() + timeoutMs;
		let expired = false;
		const alive = () => !expired && performance.now() < deadline;
		const work = Promise.resolve()
			.then(() => {
				if (!alive()) throw new Error("rivet_topic.timeout");
				return run(alive, controller.signal);
			})
			.finally(() => {
				active--;
			});
		const inTime = work.then((value) => {
			if (!alive()) throw new Error("rivet_topic.timeout");
			return value;
		});
		let timer: ReturnType<typeof setTimeout> | undefined;
		const timeout = new Promise<never>((_resolve, reject) => {
			timer = setTimeout(() => {
				expired = true;
				controller.abort();
				reject(new Error("rivet_topic.timeout"));
			}, timeoutMs);
		});
		try {
			return await Promise.race([inTime, timeout]);
		} finally {
			if (timer !== undefined) clearTimeout(timer);
		}
	};
	const request = async (
		method: TopicMethod,
		payload: Readonly<Record<string, unknown>>,
		op?: DurableMessagingOperation,
	): Promise<unknown> => {
		const encoded = canonical(payload);
		if (Buffer.byteLength(encoded) > MAX_REQUEST_BYTES) return invalid();
		const raw = encoder.encode(encoded);
		const facts = {
			actorName: scope.actorName,
			actorKey: scope.actorKey,
			tenant: scope.tenant,
			instance: scope.instance,
			semanticDigest: scope.semanticDigest,
			limits: scope.limits,
			actorCapabilities: scope.actorCapabilities,
			method,
			requestBase64: Buffer.from(raw).toString("base64"),
		};
		const observation: RivetDurableTopicRequest = Object.freeze(
			op === undefined ? facts : { ...facts, operation: op },
		);
		return bounded(async (alive, signal) => {
			const transport = Object.freeze({
				binding: scope,
				request: observation,
				fetch,
				maxRequestBytes: MAX_REQUEST_BYTES,
				maxResponseBytes: MAX_RESPONSE_BYTES,
				maxChunkBytes: MAX_RESPONSE_BYTES,
				maxResponseChunks: MAX_RESPONSE_CHUNKS,
			});
			if (
				(await verifyTransport(
					Object.freeze({ ...transport, phase: "dispatch" as const }),
				)) !== true ||
				!alive()
			)
				throw new Error("rivet_topic.transport_unverified");
			const credentials = headers(await authorize(observation));
			if (
				!alive() ||
				((method === "events" || method === "read-log") && !metadata.active)
			)
				throw new Error("rivet_topic.timeout");
			const response = await fetch(`/${method}`, {
				method: "POST",
				headers: credentials,
				body: encoded,
				redirect: "error",
				signal,
			});
			if (!alive()) {
				await cancelResponse(response);
				throw new Error("rivet_topic.timeout");
			}
			const content = await responseBytes(response, alive, signal);
			if (!alive()) throw new Error("rivet_topic.timeout");
			const disclosure = Object.freeze({
				...observation,
				responseBase64: Buffer.from(content).toString("base64"),
			});
			if (
				(await verifyTransport(
					Object.freeze({
						...transport,
						phase: "disclose" as const,
						responseBase64: disclosure.responseBase64,
					}),
				)) !== true ||
				!alive()
			)
				throw new Error("rivet_topic.transport_unverified");
			if (
				(await revalidate(disclosure)) !== true ||
				!alive() ||
				((method === "events" || method === "read-log") && !metadata.active)
			)
				throw new Error("rivet_topic.unauthorized");
			const textValue = decoder.decode(content);
			const parsed: unknown = JSON.parse(textValue);
			if (canonical(parsed) !== textValue) return invalid();
			return parsed;
		});
	};
	const supportsMutation = (method: TopicMethod): boolean => {
		const cap = scope.actorCapabilities;
		switch (method) {
			case "ensure-topic":
				return cap.topicCreation;
			case "ensure-subscription":
				return cap.consumerGroups && cap.deadLetter;
			case "publish":
				return cap.publish;
			case "consume":
				return cap.consumerGroups && cap.leases && cap.deadLetter;
			case "ack":
				return (
					cap.consumerGroups &&
					cap.leases &&
					cap.acknowledgement &&
					cap.deadLetter
				);
			case "nack":
				return cap.consumerGroups && cap.leases && cap.deadLetter;
			case "compact":
				return cap.compaction;
			default:
				return false;
		}
	};
	const mutation = async <T>(
		input: unknown,
		method: TopicMethod,
		capture: (
			op: DurableMessagingOperation,
		) => Readonly<Record<string, unknown>>,
		receive: (value: unknown) => T,
	): Promise<DurableMessagingOutcome<T>> => {
		let op: DurableMessagingOperation;
		try {
			op = requestOperation(input);
		} catch (error) {
			if (permanentlyMalformedOperation(input))
				return { status: "rejected", code: "invalid-argument" };
			throw error;
		}
		try {
			let captured: Readonly<Record<string, unknown>>;
			let valid = true;
			try {
				captured = capture(op);
			} catch {
				captured = wireFallback(input, op);
				valid = false;
			}
			const result = outcome(
				await request(method, captured, op),
				op,
				(value) => {
					if (!valid) return invalid();
					return receive(value);
				},
			);
			if (result.status === "committed" && !supportsMutation(method))
				return invalid();
			return result;
		} catch {
			return { status: "unknown", operation: op };
		}
	};
	const client: RivetDurableTopicClient = {
		get actorCapabilities() {
			if (!metadata.active) throw new Error("rivet_topic.metadata_revoked");
			return scope.actorCapabilities;
		},
		get limits() {
			if (!metadata.active) throw new Error("rivet_topic.metadata_revoked");
			return scope.limits;
		},
		ensureTopic: (input) => {
			let topic: string;
			return mutation(
				input,
				"ensure-topic",
				(op) => {
					const d = record(input, ["operation", "topic"]);
					topic = text(d.topic, scope.limits.nameBytes);
					return { operation: op, topic };
				},
				(value) => {
					const d = record(value, ["topic"]);
					if (d.topic !== topic) return invalid();
					return { topic };
				},
			);
		},
		ensureSubscription: (input) => {
			let expected: DurableMessagingSubscription;
			return mutation(
				input,
				"ensure-subscription",
				(op) => {
					const d = record(input, ["operation", "subscription"]);
					expected = subscription(d.subscription, scope.limits);
					return { operation: op, subscription: expected };
				},
				(value) => {
					const d = record(value, [
						"subscription",
						"firstAvailableSequence",
						"historyTruncated",
					]);
					const actual = subscription(d.subscription, scope.limits);
					if (canonical(actual) !== canonical(expected)) return invalid();
					const first = integer(
						d.firstAvailableSequence,
						Number.MAX_SAFE_INTEGER,
						1,
					);
					if (
						typeof d.historyTruncated !== "boolean" ||
						d.historyTruncated !== first > 1
					)
						return invalid();
					return {
						subscription: actual,
						firstAvailableSequence: first,
						historyTruncated: d.historyTruncated,
					};
				},
			);
		},
		publish: (input) => {
			let expected: string;
			return mutation(
				input,
				"publish",
				(op) => {
					const d = record(input, ["operation", "topic", "message"]);
					const msg = message(d.message, scope.limits);
					expected = msg.id;
					return {
						operation: op,
						topic: text(d.topic, scope.limits.nameBytes),
						message: msg,
					};
				},
				(value) => {
					const d = record(value, ["messageId", "sequence"]);
					if (d.messageId !== expected) return invalid();
					return {
						messageId: expected,
						sequence: integer(d.sequence, Number.MAX_SAFE_INTEGER, 1),
					};
				},
			);
		},
		consume: (input) => {
			let topic: string;
			let group: string;
			let count: number;
			return mutation(
				input,
				"consume",
				(op) => {
					const d = record(input, [
						"operation",
						"topic",
						"consumerGroup",
						"maxMessages",
						"visibilityTimeoutMs",
					]);
					topic = text(d.topic, scope.limits.nameBytes);
					group = text(d.consumerGroup, scope.limits.nameBytes);
					count = integer(d.maxMessages, scope.limits.batchSize, 1);
					return {
						operation: op,
						topic,
						consumerGroup: group,
						maxMessages: count,
						visibilityTimeoutMs: integer(
							d.visibilityTimeoutMs,
							scope.limits.leaseMs,
							1,
						),
					};
				},
				(value) => {
					const result = deliveries(value, topic, group, count, scope.limits);
					if (
						!scope.actorCapabilities.deadLetter &&
						result.some(
							(delivery) =>
								"deadLetter" in delivery && delivery.deadLetter !== undefined,
						)
					)
						return invalid();
					return result;
				},
			);
		},
		ack: (input) => {
			let messageId: string;
			let sequence: number;
			return mutation(
				input,
				"ack",
				(op) => {
					const d = record(input, [
						"operation",
						"topic",
						"consumerGroup",
						"messageId",
						"sequence",
						"leaseId",
					]);
					messageId = text(d.messageId, scope.limits.nameBytes);
					sequence = integer(d.sequence, Number.MAX_SAFE_INTEGER, 1);
					return {
						operation: op,
						topic: text(d.topic, scope.limits.nameBytes),
						consumerGroup: text(d.consumerGroup, scope.limits.nameBytes),
						messageId,
						sequence,
						leaseId: text(d.leaseId, scope.limits.nameBytes),
					};
				},
				(value) => {
					const d = record(value, ["messageId", "sequence"]);
					if (d.messageId !== messageId || d.sequence !== sequence)
						return invalid();
					return { messageId, sequence };
				},
			);
		},
		nack: (input) => {
			let messageId: string;
			let sequence: number;
			return mutation(
				input,
				"nack",
				(op) => {
					const d = record(input, [
						"operation",
						"topic",
						"consumerGroup",
						"messageId",
						"sequence",
						"leaseId",
						"reason",
					]);
					messageId = text(d.messageId, scope.limits.nameBytes);
					sequence = integer(d.sequence, Number.MAX_SAFE_INTEGER, 1);
					return {
						operation: op,
						topic: text(d.topic, scope.limits.nameBytes),
						consumerGroup: text(d.consumerGroup, scope.limits.nameBytes),
						messageId,
						sequence,
						leaseId: text(d.leaseId, scope.limits.nameBytes),
						reason: text(d.reason, scope.limits.reasonBytes, true, true),
					};
				},
				(value) => {
					const d = record(
						value,
						["messageId", "sequence", "disposition"],
						["deadLetterMessageId", "deadLetterSequence"],
					);
					if (d.messageId !== messageId || d.sequence !== sequence)
						return invalid();
					if (d.disposition === "released") {
						record(value, ["messageId", "sequence", "disposition"]);
						return { messageId, sequence, disposition: "released" as const };
					}
					if (
						d.disposition !== "dead-lettered" ||
						!scope.actorCapabilities.deadLetter
					)
						return invalid();
					const settled = record(value, [
						"messageId",
						"sequence",
						"disposition",
						"deadLetterMessageId",
						"deadLetterSequence",
					]);
					return {
						messageId,
						sequence,
						disposition: "dead-lettered" as const,
						deadLetterMessageId: text(
							settled.deadLetterMessageId,
							scope.limits.nameBytes,
						),
						deadLetterSequence: integer(
							settled.deadLetterSequence,
							Number.MAX_SAFE_INTEGER,
							1,
						),
					};
				},
			);
		},
		compact: (input) => {
			let topic: string;
			let throughSequence: number;
			return mutation(
				input,
				"compact",
				(op) => {
					const d = record(input, ["operation", "topic", "throughSequence"]);
					topic = text(d.topic, scope.limits.nameBytes);
					throughSequence = integer(d.throughSequence);
					return { operation: op, topic, throughSequence };
				},
				(value) => {
					const d = record(value, [
						"topic",
						"firstAvailableSequence",
						"removedMessages",
					]);
					const first = integer(
						d.firstAvailableSequence,
						Number.MAX_SAFE_INTEGER,
						1,
					);
					const removed = integer(
						d.removedMessages,
						scope.limits.retainedMessages,
					);
					if (d.topic !== topic || (removed > 0 && first - 1 > throughSequence))
						return invalid();
					return {
						topic,
						firstAvailableSequence: first,
						removedMessages: removed,
					};
				},
			);
		},
		readRetainedLog: async (input) => {
			let topic: string;
			let afterSequence: number;
			let limit: number;
			try {
				const d = record(input, ["topic", "afterSequence", "limit"]);
				topic = text(d.topic, DURABLE_MESSAGING_LIMITS.nameBytes);
				afterSequence = integer(d.afterSequence);
				limit = integer(d.limit, DURABLE_MESSAGING_LIMITS.batchSize, 1);
			} catch {
				return { status: "rejected", code: "invalid-argument" };
			}
			try {
				if (!metadata.active) throw new Error("rivet_topic.metadata_revoked");
				const raw = await request("read-log", { topic, afterSequence, limit });
				if (!metadata.active) throw new Error("rivet_topic.metadata_revoked");
				const result = retainedLog(
					raw,
					topic,
					afterSequence,
					Math.min(limit, scope.limits.batchSize),
					scope.limits,
				);
				if (
					result.status !== "rejected" &&
					!scope.actorCapabilities.readRetainedLog
				)
					return invalid();
				if (
					(limit > scope.limits.batchSize ||
						Buffer.byteLength(topic, "utf8") > scope.limits.nameBytes) &&
					(result.status !== "rejected" || result.code !== "invalid-argument")
				)
					return invalid();
				return result;
			} catch {
				return { status: "rejected", code: "unavailable" };
			}
		},
		events: async (input) => {
			let afterSequence: number;
			let limit: number;
			try {
				const d = record(input, ["afterSequence", "limit"]);
				afterSequence = integer(d.afterSequence);
				limit = integer(d.limit, DURABLE_MESSAGING_LIMITS.eventPageSize, 1);
			} catch {
				return { status: "rejected", code: "invalid-argument" };
			}
			try {
				if (!metadata.active) throw new Error("rivet_topic.metadata_revoked");
				const raw = await request("events", { afterSequence, limit });
				if (!metadata.active) throw new Error("rivet_topic.metadata_revoked");
				const result = audit(
					raw,
					afterSequence,
					Math.min(limit, scope.limits.eventPageSize),
					scope.limits,
				);
				if (
					result.status !== "rejected" &&
					!scope.actorCapabilities.auditEvents
				)
					return invalid();
				if (
					limit > scope.limits.eventPageSize &&
					(result.status !== "rejected" || result.code !== "invalid-argument")
				)
					return invalid();
				return result;
			} catch {
				return { status: "rejected", code: "unavailable" };
			}
		},
	};
	Object.freeze(client);
	const metadataGrant =
		settings.metadataGrant as RivetDurableTopicMetadataGrant;
	writePrivate(
		clientConstructions,
		client,
		Object.freeze({
			binding: scope,
			metadataGrant,
			metadata,
			verifyTransport,
			authorize,
			revalidate,
			fetch,
			timeoutMs,
			maxInFlight,
		}),
	);
	return client;
}
/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */
