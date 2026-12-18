import { Buffer } from "node:buffer";
/* oxlint-disable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */
import { types } from "node:util";
import {
	type DurableMessagingLimits,
	type DurableMessagingOperation,
	type DurableMessagingSubscription,
	parseDurableMessagingOperation,
} from "@hobo/core";

const apply = Reflect.apply;
const includes = Array.prototype.includes;
const some = Array.prototype.some;

export function createDurableTopicCodec(invalid: () => never) {
	function record(
		value: unknown,
		required: readonly string[],
		optional: readonly string[] = [],
	): Record<string, unknown> {
		if (
			typeof value !== "object" ||
			value === null ||
			types.isProxy(value) ||
			Array.isArray(value)
		)
			return invalid();
		const prototype = Object.getPrototypeOf(value);
		if (prototype !== Object.prototype && prototype !== null) return invalid();
		const keys = Reflect.ownKeys(value);
		if (
			keys.length > required.length + optional.length ||
			apply(some, keys, [
				(key: string | symbol) =>
					typeof key !== "string" ||
					(!apply(includes, required, [key]) &&
						!apply(includes, optional, [key])),
			])
		)
			return invalid();
		const result: Record<string, unknown> = Object.create(null);
		for (const key of keys) {
			if (typeof key !== "string") return invalid();
			const descriptor = Object.getOwnPropertyDescriptor(value, key);
			if (
				descriptor === undefined ||
				!Object.hasOwn(descriptor, "value") ||
				!descriptor.enumerable
			)
				return invalid();
			result[key] = descriptor.value;
		}
		if (apply(some, required, [(key: string) => !Object.hasOwn(result, key)]))
			return invalid();
		return result;
	}
	function array(value: unknown, max: number): unknown[] {
		if (types.isProxy(value) || !Array.isArray(value)) return invalid();
		const len = Object.getOwnPropertyDescriptor(value, "length")?.value;
		if (
			!Number.isSafeInteger(len) ||
			len < 0 ||
			len > max ||
			Reflect.ownKeys(value).length !== len + 1
		)
			return invalid();
		const out: unknown[] = [];
		for (let i = 0; i < len; i++) {
			const property = Object.getOwnPropertyDescriptor(value, String(i));
			if (
				property === undefined ||
				!Object.hasOwn(property, "value") ||
				!property.enumerable
			)
				return invalid();
			out.push(property.value);
		}
		return out;
	}
	function text(
		value: unknown,
		max: number,
		empty = false,
		controls = false,
	): string {
		if (
			typeof value !== "string" ||
			(!empty && value.length === 0) ||
			value.length > max ||
			/[\p{Cs}]/u.test(value) ||
			(!controls && /[\p{Cc}]/u.test(value)) ||
			Buffer.byteLength(value, "utf8") > max
		)
			return invalid();
		return value;
	}
	function integer(
		value: unknown,
		max = Number.MAX_SAFE_INTEGER,
		min = 0,
	): number {
		if (
			typeof value !== "number" ||
			!Number.isSafeInteger(value) ||
			value < min ||
			value > max
		)
			return invalid();
		return value;
	}
	function bytes(value: unknown, max: number): Uint8Array {
		if (types.isProxy(value) || !types.isUint8Array(value)) return invalid();
		const proto = Object.getPrototypeOf(Uint8Array.prototype);
		const size = Object.getOwnPropertyDescriptor(proto, "byteLength")?.get;
		const buffer = Object.getOwnPropertyDescriptor(proto, "buffer")?.get;
		if (size === undefined || buffer === undefined) return invalid();
		const n = size.call(value);
		const parent = buffer.call(value);
		if (
			!Number.isSafeInteger(n) ||
			n < 0 ||
			n > max ||
			types.isSharedArrayBuffer(parent) ||
			Reflect.ownKeys(value).length !== n
		)
			return invalid();
		const p = Object.getPrototypeOf(value);
		if (p !== Uint8Array.prototype && p !== Buffer.prototype) return invalid();
		const copy = new Uint8Array(n);
		Uint8Array.prototype.set.call(copy, value);
		return copy;
	}
	function operation(input: unknown): DurableMessagingOperation {
		const fields = record(input, ["id", "expiresAtMs"]);
		return parseDurableMessagingOperation({
			id: fields.id,
			expiresAtMs: fields.expiresAtMs,
		});
	}
	function requestOperation(value: unknown): DurableMessagingOperation {
		if (
			typeof value !== "object" ||
			value === null ||
			types.isProxy(value) ||
			Array.isArray(value)
		)
			return invalid();
		const field = Object.getOwnPropertyDescriptor(value, "operation");
		if (
			field === undefined ||
			!Object.hasOwn(field, "value") ||
			!field.enumerable
		)
			return invalid();
		return operation(field.value);
	}

	function message(value: unknown, cap: DurableMessagingLimits) {
		const d = record(value, ["id", "subject", "payload", "attributes"]);
		let total = 0;
		const seen = new Set<string>();
		const attributes = array(d.attributes, cap.attributeCount).map((entry) => {
			const item = record(entry, ["key", "value"]);
			const key = text(item.key, cap.attributeBytes, false, true);
			const val = text(item.value, cap.attributeBytes, true, true);
			total += Buffer.byteLength(key) + Buffer.byteLength(val);
			if (seen.has(key) || total > cap.attributeBytes) return invalid();
			seen.add(key);
			return { key, value: val };
		});
		return {
			id: text(d.id, cap.nameBytes),
			subject: text(d.subject, cap.nameBytes),
			payload: Buffer.from(bytes(d.payload, cap.payloadBytes)).toString(
				"base64",
			),
			attributes,
		};
	}

	function permanentlyMalformedOperation(value: unknown): boolean {
		try {
			if (
				typeof value !== "object" ||
				value === null ||
				types.isProxy(value) ||
				Array.isArray(value)
			)
				return false;
			const field = Object.getOwnPropertyDescriptor(value, "operation");
			if (
				field === undefined ||
				!Object.hasOwn(field, "value") ||
				!field.enumerable
			)
				return false;
			const envelope = record(field.value, ["id", "expiresAtMs"]);
			if (
				typeof envelope.id !== "string" ||
				typeof envelope.expiresAtMs !== "number"
			)
				return false;
			try {
				parseDurableMessagingOperation({
					id: envelope.id,
					expiresAtMs: envelope.expiresAtMs,
				});
				return false;
			} catch {
				return true;
			}
		} catch {
			return false;
		}
	}
	function subscription(
		value: unknown,
		cap: DurableMessagingLimits,
	): DurableMessagingSubscription {
		const d = record(value, [
			"topic",
			"consumerGroup",
			"deadLetterTopic",
			"maxDeliveryAttempts",
			"startAt",
		]);
		const topic = text(d.topic, cap.nameBytes);
		const deadLetterTopic = text(d.deadLetterTopic, cap.nameBytes);
		if (
			topic === deadLetterTopic ||
			(d.startAt !== "earliest" && d.startAt !== "latest")
		)
			return invalid();
		return Object.freeze({
			topic,
			consumerGroup: text(d.consumerGroup, cap.nameBytes),
			deadLetterTopic,
			maxDeliveryAttempts: integer(
				d.maxDeliveryAttempts,
				cap.deliveryAttempts,
				1,
			),
			startAt: d.startAt,
		});
	}

	function decodedMessage(value: unknown, cap: DurableMessagingLimits) {
		const d = record(value, ["id", "subject", "payload", "attributes"]);
		const payload = text(
			d.payload,
			Math.ceil(cap.payloadBytes / 3) * 4,
			true,
			true,
		);
		if (
			!/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/u.test(
				payload,
			)
		)
			return invalid();
		const binary = Buffer.from(payload, "base64");
		if (
			binary.length > cap.payloadBytes ||
			binary.toString("base64") !== payload
		)
			return invalid();
		const captured = message(
			{
				id: d.id,
				subject: d.subject,
				payload: new Uint8Array(binary),
				attributes: d.attributes,
			},
			cap,
		);
		return { ...captured, payload: new Uint8Array(binary) };
	}

	function deliveries(
		value: unknown,
		topic: string,
		group: string,
		maximum: number,
		cap: DurableMessagingLimits,
	) {
		const ids = new Set<string>();
		const sequences = new Set<number>();
		const leases = new Set<string>();
		return array(value, maximum).map((item) => {
			const d = record(
				item,
				[
					"message",
					"sequence",
					"topic",
					"consumerGroup",
					"leaseId",
					"leaseExpiresAtMs",
					"deliveryAttempt",
				],
				["deadLetter"],
			);
			const msg = decodedMessage(d.message, cap);
			const sequence = integer(d.sequence, Number.MAX_SAFE_INTEGER, 1);
			const leaseId = text(d.leaseId, cap.nameBytes);
			if (
				d.topic !== topic ||
				d.consumerGroup !== group ||
				ids.has(msg.id) ||
				sequences.has(sequence) ||
				leases.has(leaseId)
			)
				return invalid();
			ids.add(msg.id);
			sequences.add(sequence);
			leases.add(leaseId);
			let deadLetter:
				| {
						sourceTopic: string;
						consumerGroup: string;
						originalMessageId: string;
						originalSequence: number;
						deliveryAttempt: number;
						cause: { kind: "lease-expired" } | { kind: "nack"; reason: string };
				  }
				| undefined;
			if (d.deadLetter !== undefined) {
				const origin = record(d.deadLetter, [
					"sourceTopic",
					"consumerGroup",
					"originalMessageId",
					"originalSequence",
					"deliveryAttempt",
					"cause",
				]);
				const sourceTopic = text(origin.sourceTopic, cap.nameBytes);
				if (sourceTopic === topic) return invalid();
				const cause = record(origin.cause, ["kind"], ["reason"]);
				let parsedCause:
					| { kind: "lease-expired" }
					| { kind: "nack"; reason: string };
				if (cause.kind === "lease-expired") {
					record(origin.cause, ["kind"]);
					parsedCause = { kind: "lease-expired" };
				} else if (cause.kind === "nack") {
					const raw = record(origin.cause, ["kind", "reason"]);
					parsedCause = {
						kind: "nack",
						reason: text(raw.reason, cap.reasonBytes, true, true),
					};
				} else return invalid();
				deadLetter = {
					sourceTopic,
					consumerGroup: text(origin.consumerGroup, cap.nameBytes),
					originalMessageId: text(origin.originalMessageId, cap.nameBytes),
					originalSequence: integer(
						origin.originalSequence,
						Number.MAX_SAFE_INTEGER,
						1,
					),
					deliveryAttempt: integer(
						origin.deliveryAttempt,
						cap.deliveryAttempts,
						1,
					),
					cause: parsedCause,
				};
			}
			const delivery = {
				message: msg,
				sequence,
				topic,
				consumerGroup: group,
				leaseId,
				leaseExpiresAtMs: integer(
					d.leaseExpiresAtMs,
					Number.MAX_SAFE_INTEGER,
					1,
				),
				deliveryAttempt: integer(d.deliveryAttempt, cap.deliveryAttempts, 1),
			};
			if (deadLetter === undefined) return delivery;
			return { ...delivery, deadLetter };
		});
	}

	return {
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
	};
}

/* oxlint-enable anti-slop/no-unknown-parameters, anti-slop/no-unknown-returns, anti-slop/no-runtime-typeof, anti-slop/no-unsafe-dictionary-type */
