import type { DurableMessaging } from "@hobo/core";
import {
	snapshotAtomicTopicAck,
	snapshotAtomicTopicConsume,
	snapshotAtomicTopicNack,
	snapshotAtomicTopicSubscription,
} from "@hobo/runtime-core/atomic-topic-port";
import {
	createDurableMessagingLimitsGrant,
	createDurableMessagingPortMetadataGrant,
	createDurableMessagingWitHost,
	type DurableMessagingAuthorization,
	type DurableMessagingLifecycle,
	revokeDurableMessagingWitHost,
} from "@hobo/runtime-core/durable-messaging-host";
import type { AwsTopicSubscriptionRequest } from "./aws-scoped-topic.js";

const apply = Reflect.apply;
const includes = Array.prototype.includes;
const freeze = Object.freeze;
const mapGet = Map.prototype.get;
const mapSet = Map.prototype.set;

export function createAwsTopicWitScope(options: {
	readonly members: readonly {
		readonly port: DurableMessaging;
		readonly topic: string;
		readonly allow: readonly string[];
		readonly current: (request?: AwsTopicSubscriptionRequest) => boolean;
	}[];
	readonly lifecycle: DurableMessagingLifecycle;
}) {
	const { members, lifecycle } = options;
	const first = members[0];
	if (!first) throw new Error("topic bus is empty");
	const byTopic = new Map<string, (typeof members)[number]>();
	for (let index = 0; index < members.length; index++) {
		const member = members[index];
		if (!member || apply(mapGet, byTopic, [member.topic]))
			throw new Error("topic bus is invalid");
		apply(mapSet, byTopic, [member.topic, member]);
	}
	const select = (topic: string) => {
		const member: (typeof members)[number] | undefined = apply(
			mapGet,
			byTopic,
			[topic],
		);
		if (!member) throw new Error("topic is unavailable");
		return member.port;
	};
	const port: DurableMessaging = {
		limits: first.port.limits,
		ensureTopic: (input) => select(input.topic).ensureTopic(input),
		ensureSubscription: (input) =>
			select(input.subscription.topic).ensureSubscription(input),
		publish: (input) => select(input.topic).publish(input),
		consume: (input) => select(input.topic).consume(input),
		ack: (input) => select(input.topic).ack(input),
		nack: (input) => select(input.topic).nack(input),
		compact: (input) => select(input.topic).compact(input),
		events: (input) => first.port.events(input),
	};
	freeze(port);
	const current = () => {
		for (let index = 0; index < members.length; index++)
			if (!members[index]?.current()) return false;
		return true;
	};
	const limitsGrant = createDurableMessagingLimitsGrant();
	const portMetadataGrant = createDurableMessagingPortMetadataGrant({
		port,
		limits: port.limits,
		verify: () => current(),
	});
	const authorize = (request: DurableMessagingAuthorization): boolean => {
		const member: (typeof members)[number] | undefined = apply(
			mapGet,
			byTopic,
			[request.topic],
		);
		if (!member) return false;
		const { topic, allow } = member;
		if (request.method === "publish")
			return apply(includes, allow, ["publish"]) && member.current();
		if (!apply(includes, allow, ["subscribe"])) return false;
		if (request.operation === undefined || request.consumerGroup === undefined)
			return false;
		try {
			const common = {
				operation: request.operation,
				consumerGroup: request.consumerGroup,
			};
			let scoped: AwsTopicSubscriptionRequest;
			switch (request.method) {
				case "ensureSubscription":
					if (
						request.deadLetterTopic === undefined ||
						request.maxDeliveryAttempts === undefined ||
						request.startAt === undefined
					)
						return false;
					scoped = {
						kind: "ensure-subscription",
						input: snapshotAtomicTopicSubscription(
							{
								operation: request.operation,
								subscription: {
									consumerGroup: request.consumerGroup,
									deadLetterTopic: request.deadLetterTopic,
									maxDeliveryAttempts: request.maxDeliveryAttempts,
									startAt: request.startAt,
								},
							},
							topic,
						),
					};
					break;
				case "consume":
					if (
						request.maxMessages === undefined ||
						request.visibilityTimeoutMs === undefined
					)
						return false;
					scoped = {
						kind: "consume",
						input: snapshotAtomicTopicConsume(
							{
								...common,
								maxMessages: request.maxMessages,
								visibilityTimeoutMs: request.visibilityTimeoutMs,
							},
							topic,
						),
					};
					break;
				case "ack":
					if (
						request.messageId === undefined ||
						request.sequence === undefined ||
						request.leaseId === undefined
					)
						return false;
					scoped = {
						kind: "ack",
						input: snapshotAtomicTopicAck(
							{
								...common,
								messageId: request.messageId,
								sequence: request.sequence,
								leaseId: request.leaseId,
							},
							topic,
						),
					};
					break;
				case "nack":
					if (
						request.messageId === undefined ||
						request.sequence === undefined ||
						request.leaseId === undefined ||
						request.reason === undefined
					)
						return false;
					scoped = {
						kind: "nack",
						input: snapshotAtomicTopicNack(
							{
								...common,
								messageId: request.messageId,
								sequence: request.sequence,
								leaseId: request.leaseId,
								reason: request.reason,
							},
							topic,
						),
					};
					break;
				default:
					return false;
			}
			return member.current(freeze(scoped));
		} catch {
			return false;
		}
	};
	const host = createDurableMessagingWitHost(port, {
		limitsGrant,
		portMetadataGrant,
		lifecycle,
		authorize,
	});
	return freeze({
		host,
		revoke() {
			limitsGrant.revoke();
			portMetadataGrant.revoke();
			revokeDurableMessagingWitHost(host);
		},
	});
}
