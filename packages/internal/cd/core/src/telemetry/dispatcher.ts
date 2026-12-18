import type { DurableEventStore, JsonValue, PrincipalRef } from "@hobo/core";
import {
	isJsonObject,
	isNumber,
	isText,
	sha256Hex,
	toJsonValue,
} from "../promotion/journal.js";

type Message = Readonly<{
	queueName: string;
	messageId: string;
	idempotencyKey: string;
	body: JsonValue;
	deliveryAttempt: number;
}>;
type Journal = Pick<DurableEventStore, "getStreamHead" | "read" | "commit"> & {
	acquireActorLease?(input: {
		key: string;
		holderId: string;
		leaseTtlMs: number;
	}): { fenceToken: bigint };
	releaseActorLease?(key: string, holderId: string, fenceToken: bigint): void;
	leaseMessages(input: {
		queueName: string;
		leaseId: string;
		leaseFence: bigint;
		visibilityTimeoutMs: number;
		maxMessages: number;
	}): readonly Message[];
	completeMessage(
		messageId: string,
		leaseId: string,
		leaseFence: bigint,
		attempt: number,
	): boolean;
};
type Route = Readonly<{
	tenant: string;
	binding: string;
	queueName: string;
	onCall: string;
	reviewOnce: (
		incident: NonNullable<ReturnType<typeof decode>>,
		signal: AbortSignal,
	) => Promise<"accepted" | "unavailable">;
}>;
const hash = (...parts: string[]) => sha256Hex(JSON.stringify(parts));

function digest<T>(value: T): value is T & string {
	return isText(value) && /^[0-9a-f]{64}$/.test(value);
}

function decode(tenant: string, binding: string, message: Message) {
	const { body } = message;
	if (
		!isJsonObject(body) ||
		body.binding !== binding ||
		!isJsonObject(body.row)
	)
		return;
	const { incident, key, signal, transition, row } = body;
	const { seq, evidence, observedAtMs } = row;
	if (
		!digest(incident) ||
		!digest(evidence) ||
		key !== message.idempotencyKey ||
		!isNumber(seq) ||
		!Number.isSafeInteger(seq) ||
		seq < 1 ||
		!isNumber(observedAtMs) ||
		!Number.isSafeInteger(observedAtMs) ||
		observedAtMs < 0 ||
		seq !== Math.floor(observedAtMs / 60000) + 1 ||
		(signal !== "application" &&
			signal !== "infrastructure" &&
			signal !== "control" &&
			signal !== "mixed" &&
			signal !== "telemetry-gap") ||
		(transition !== "investigate" &&
			transition !== "escalate" &&
			transition !== "verify-recovery") ||
		key !== hash(incident, evidence, transition)
	)
		return;
	const cause = hash(tenant, binding, incident, signal);
	return Object.freeze({
		binding,
		incident,
		signal,
		transition,
		seq,
		evidence,
		cause,
		key: hash(cause, key),
	});
}

async function review(
	route: Route,
	event: NonNullable<ReturnType<typeof decode>>,
	signal: AbortSignal,
) {
	const deadline = new AbortController();
	const stop = AbortSignal.any([signal, deadline.signal]);
	const timer = setTimeout(() => deadline.abort(), 10000);
	let cancel: (() => void) | undefined;
	const expired = new Promise<"unavailable">((resolve) => {
		cancel = () => resolve("unavailable");
		stop.addEventListener("abort", cancel, { once: true });
	});
	try {
		stop.throwIfAborted();
		const result = await Promise.race([route.reviewOnce(event, stop), expired]);
		return result === "accepted" ? "accepted" : "unavailable";
	} catch {
		return "unavailable";
	} finally {
		clearTimeout(timer);
		if (cancel) stop.removeEventListener("abort", cancel);
	}
}

const batchSize = 8;

function rotation(store: Journal, routes: readonly Route[], leaseId: string) {
	if (routes.length <= batchSize) return () => 0;
	if (!store.acquireActorLease || !store.releaseActorLease)
		throw new RangeError("Missing durable incident rotation");
	const acquire = store.acquireActorLease.bind(store);
	const release = store.releaseActorLease.bind(store);
	const key = `cd.incident.rotation/${hash(
		...routes.map(({ tenant, binding, queueName }) =>
			hash(tenant, binding, queueName),
		),
	)}`;
	const holderId = hash(leaseId);
	const batches = BigInt(Math.ceil(routes.length / batchSize));
	return () => {
		const { fenceToken } = acquire({ key, holderId, leaseTtlMs: 1000 });
		release(key, holderId, fenceToken);
		if (fenceToken < 1n) throw new RangeError("Invalid incident rotation");
		return Number((fenceToken - 1n) % batches) * batchSize;
	};
}

export function createIncidentDispatcher(
	options: Readonly<{
		store: Journal;
		actor: PrincipalRef;
		leaseId: string;
		leaseFence: bigint;
		routes: readonly Route[];
	}>,
) {
	const { store, actor, leaseId, leaseFence, routes } = options;
	if (
		!store.getStreamHead ||
		!leaseId ||
		leaseFence < 1n ||
		!routes.length ||
		routes.length > 128
	)
		throw new RangeError("Missing incident worker authority");
	const head = (stream: string) => store.getStreamHead?.(stream)?.revision ?? 0;
	const queues = new Set<string>();
	const targets = new Set<string>();
	const lanes = routes.map((route) => {
		const { tenant, binding, queueName, onCall } = route;
		if (
			!tenant ||
			!digest(binding) ||
			!queueName ||
			!onCall ||
			queues.has(queueName) ||
			targets.has(binding)
		)
			throw new RangeError("Invalid or ambiguous incident route");
		queues.add(queueName);
		const controller = new AbortController();
		targets.add(binding);
		const retirement = `cd.incident.retired/${hash(tenant, binding)}`;
		return { route: Object.freeze({ ...route }), controller, retirement };
	});
	if (lanes.length > batchSize)
		lanes.sort((a, b) =>
			a.route.queueName < b.route.queueName
				? -1
				: a.route.queueName > b.route.queueName
					? 1
					: 0,
		);
	const nextOffset = rotation(
		store,
		lanes.map(({ route }) => route),
		leaseId,
	);
	let running = false;
	const worker = new AbortController();
	async function consume(lane: (typeof lanes)[number], signal: AbortSignal) {
		const { route, retirement, controller } = lane;
		const { binding, tenant, queueName, onCall } = route;
		const stop = AbortSignal.any([signal, controller.signal, worker.signal]);
		try {
			if (stop.aborted || head(retirement)) return "stopped";
			const [message] = store.leaseMessages({
				queueName,
				leaseId,
				leaseFence,
				maxMessages: 1,
				visibilityTimeoutMs: 30000,
			});
			if (!message) return "idle";
			if (message.queueName !== queueName) return "refused";
			const event = decode(tenant, binding, message);
			const complete = () =>
				store.completeMessage(
					message.messageId,
					leaseId,
					leaseFence,
					message.deliveryAttempt,
				);
			if (!event) {
				const key = hash(tenant, binding, message.messageId);
				const streamId = `cd.incident.invalid/${key}`;
				if (!head(streamId)) {
					const data = { binding, key };
					const result = await store.commit({
						streamId,
						append: { tenant, actor, fenceToken: leaseFence, expectedSeq: 0 },
						events: [{ type: "cd.IncidentRejected", data }],
						effects: [
							{
								kind: "outbox",
								destination: onCall,
								idempotencyKey: key,
								payload: data,
							},
						],
					});
					if (result.effects.length !== 1 || result.appended.length !== 1)
						return "retry";
				}
				return complete() ? "refused" : "retry";
			}
			const streamId = `cd.incident/${event.cause}`;
			const expectedSeq = head(streamId);
			if (expectedSeq) {
				let matched = false;
				for await (const prior of store.read(streamId, expectedSeq)) {
					if (
						prior.tenant !== tenant ||
						prior.seq !== expectedSeq ||
						prior.type !== "cd.IncidentRouted" ||
						!isJsonObject(prior.data)
					)
						return "refused";
					const { seq, transition } = prior.data;
					if (!isNumber(seq) || !Number.isSafeInteger(seq) || seq < 1)
						return "refused";
					if (stop.aborted || head(retirement)) return "stopped";
					if (
						seq >= event.seq ||
						transition === "verify-recovery" ||
						(transition === event.transition && event.seq - seq < 5)
					)
						return complete() ? "duplicate" : "retry";
					matched = true;
					break;
				}
				if (!matched) return "retry";
			}
			if (stop.aborted || head(retirement)) return "stopped";
			const result =
				event.transition === "escalate" ||
				event.signal === "mixed" ||
				event.signal === "telemetry-gap"
					? "escalated"
					: await review(route, event, stop);
			if (stop.aborted || head(retirement)) return "stopped";
			const data = toJsonValue({ ...event, result });
			const effects =
				result === "accepted"
					? []
					: [
							{
								kind: "outbox" as const,
								destination: onCall,
								idempotencyKey: event.key,
								payload: data,
							},
						];
			const receipt = await store.commit({
				streamId,
				append: { tenant, actor, fenceToken: leaseFence, expectedSeq },
				events: [{ type: "cd.IncidentRouted", data }],
				effects,
			});
			if (
				receipt.appended.length !== 1 ||
				receipt.effects.length !== effects.length ||
				!complete()
			)
				return "retry";
			return result;
		} catch {
			return "retry";
		}
	}
	async function dispatch(signal: AbortSignal) {
		if (running || worker.signal.aborted || signal.aborted) return [];
		running = true;
		try {
			const offset = nextOffset();
			const batch = lanes.slice(offset, offset + batchSize);
			return await Promise.all(
				batch.map(async (lane) => ({
					binding: lane.route.binding,
					status: await consume(lane, signal),
				})),
			);
		} finally {
			running = false;
		}
	}
	async function retire(binding: string) {
		const lane = lanes.find((entry) => entry.route.binding === binding);
		if (!lane) throw new RangeError("Unknown incident target");
		lane.controller.abort();
		const streamId = lane.retirement;
		if (head(streamId)) return;
		const result = await store.commit({
			streamId,
			append: {
				tenant: lane.route.tenant,
				actor,
				fenceToken: leaseFence,
				expectedSeq: 0,
			},
			events: [{ type: "cd.IncidentTargetRetired", data: { binding } }],
		});
		if (result.appended.length !== 1)
			throw new Error("Retirement not committed");
	}
	return Object.freeze({ dispatch, retire, close: () => worker.abort() });
}
