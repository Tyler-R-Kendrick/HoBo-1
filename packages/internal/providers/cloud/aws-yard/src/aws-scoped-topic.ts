import type { DurableMessaging, DurableMessagingOutcome } from "@hobo/core";
import {
	type AtomicTopicAckInput,
	type AtomicTopicConsumeInput,
	type AtomicTopicNackInput,
	type AtomicTopicPublishInput,
	type AtomicTopicSubscriptionInput,
	snapshotAtomicTopicAck,
	snapshotAtomicTopicConsume,
	snapshotAtomicTopicNack,
	snapshotAtomicTopicPublish,
	snapshotAtomicTopicSubscription,
} from "@hobo/runtime-core/atomic-topic-port";

const apply = Reflect.apply;
const includes = Array.prototype.includes;
const freeze = Object.freeze;

export type AwsTopicSubscriptionRequest = Readonly<
	| {
			kind: "ensure-subscription";
			input: ReturnType<typeof snapshotAtomicTopicSubscription>;
	  }
	| { kind: "consume"; input: ReturnType<typeof snapshotAtomicTopicConsume> }
	| { kind: "ack"; input: ReturnType<typeof snapshotAtomicTopicAck> }
	| { kind: "nack"; input: ReturnType<typeof snapshotAtomicTopicNack> }
>;
export interface AwsTopicBinding {
	publish(
		input: AtomicTopicPublishInput,
	): ReturnType<DurableMessaging["publish"]>;
	ensureSubscription(
		input: AtomicTopicSubscriptionInput,
	): ReturnType<DurableMessaging["ensureSubscription"]>;
	consume(
		input: AtomicTopicConsumeInput,
	): ReturnType<DurableMessaging["consume"]>;
	ack(input: AtomicTopicAckInput): ReturnType<DurableMessaging["ack"]>;
	nack(input: AtomicTopicNackInput): ReturnType<DurableMessaging["nack"]>;
}

export function scopeAwsTopic(
	port: DurableMessaging,
	topic: string,
	allow: readonly string[],
	live: (request?: AwsTopicSubscriptionRequest) => boolean,
): AwsTopicBinding {
	const permitted = (
		operation: "publish" | "subscribe",
		request?: AwsTopicSubscriptionRequest,
	) => {
		try {
			return apply(includes, allow, [operation]) && live(request) === true;
		} catch {
			return false;
		}
	};
	const invoke = async <T>(
		operation: { readonly id: string; readonly expiresAtMs: number },
		permission: "publish" | "subscribe",
		request: AwsTopicSubscriptionRequest | undefined,
		run: () => Promise<DurableMessagingOutcome<T>>,
	): Promise<DurableMessagingOutcome<T>> => {
		const unknown = () => ({ status: "unknown" as const, operation });
		if (!permitted(permission, request)) return unknown();
		try {
			const result = await run();
			return permitted(permission, request) ? result : unknown();
		} catch {
			return unknown();
		}
	};
	return freeze({
		async publish(input: AtomicTopicPublishInput) {
			const snapshot = snapshotAtomicTopicPublish(input, topic);
			return invoke(snapshot.operation, "publish", undefined, () =>
				port.publish(snapshot),
			);
		},
		async ensureSubscription(input: AtomicTopicSubscriptionInput) {
			const snapshot = snapshotAtomicTopicSubscription(input, topic);
			const request = freeze({
				kind: "ensure-subscription" as const,
				input: snapshot,
			});
			return invoke(snapshot.operation, "subscribe", request, () =>
				port.ensureSubscription(snapshot),
			);
		},
		async consume(input: AtomicTopicConsumeInput) {
			const snapshot = snapshotAtomicTopicConsume(input, topic);
			const request = freeze({
				kind: "consume" as const,
				input: snapshot,
			});
			return invoke(snapshot.operation, "subscribe", request, () =>
				port.consume(snapshot),
			);
		},
		async ack(input: AtomicTopicAckInput) {
			const snapshot = snapshotAtomicTopicAck(input, topic);
			const request = freeze({ kind: "ack" as const, input: snapshot });
			return invoke(snapshot.operation, "subscribe", request, () =>
				port.ack(snapshot),
			);
		},
		async nack(input: AtomicTopicNackInput) {
			const snapshot = snapshotAtomicTopicNack(input, topic);
			const request = freeze({ kind: "nack" as const, input: snapshot });
			return invoke(snapshot.operation, "subscribe", request, () =>
				port.nack(snapshot),
			);
		},
	});
}
