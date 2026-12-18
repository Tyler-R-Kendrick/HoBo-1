import type { EventEnvelope, EventInput } from "@hobo/core";
import {
	parseAgentCheckpoint,
	parseAgentDelivery,
	parseAgentRoute,
	parseAgentTask,
} from "./_generated/cue/data_models/parse.js";
import type {
	AgentCheckpoint,
	AgentDelivery,
	AgentRoute,
	AgentTask,
} from "./_generated/cue/data_models/types.js";
import { agentTaskDigest } from "./agent-task.js";
import { FatalError } from "./errors.js";
import { isJsonNumber, isJsonObject, isJsonString } from "./json.js";

export type Lane = "developer" | "dedicated" | "shared" | "target";
export interface AgentWork {
	readonly task: AgentTask;
	readonly route: AgentRoute;
	readonly lane: Lane;
	readonly priority: "normal" | "urgent";
	readonly availableAt: number;
	readonly trigger: "immediate" | "scheduled" | "event";
}
interface Entry {
	work: AgentWork;
	state: "waiting" | "leased" | "dead";
	attempt: number;
	available: number;
	lease?: AgentDelivery;
	generation?: string;
}
export function positive(n: number) {
	return Number.isSafeInteger(n) && n > 0;
}
export function workFrom(event: EventInput): AgentWork {
	const data = event.data;
	if (!isJsonObject(data)) throw new FatalError("invalid work");
	const { lane, priority, availableAt, trigger } = data;
	if (
		(lane !== "developer" &&
			lane !== "dedicated" &&
			lane !== "shared" &&
			lane !== "target") ||
		(priority !== "normal" && priority !== "urgent") ||
		(trigger !== "immediate" &&
			trigger !== "scheduled" &&
			trigger !== "event") ||
		!isJsonNumber(availableAt) ||
		!positive(availableAt)
	)
		throw new FatalError("invalid work parameters");
	const task = parseAgentTask(data.task);
	const route = parseAgentRoute(data.route);
	if (
		availableAt >= task.deadline ||
		(lane === "shared" && route.billing === "subscription")
	)
		throw new FatalError("invalid work scope");
	return Object.freeze({ task, route, lane, priority, availableAt, trigger });
}
export function same(a: AgentDelivery | undefined, b: AgentDelivery) {
	return (
		a?.taskDigest === b.taskDigest &&
		a.worker === b.worker &&
		a.epoch === b.epoch &&
		a.leaseUntil === b.leaseUntil
	);
}
export function recoverable(prior: Entry | undefined, next: AgentWork) {
	return (
		prior?.state === "dead" &&
		prior.work.task.tenant === next.task.tenant &&
		prior.work.task.owner === next.task.owner &&
		prior.work.task.principal === next.task.principal &&
		prior.work.task.target === next.task.target &&
		prior.work.task.role === next.task.role &&
		prior.work.route.provider === next.route.provider &&
		prior.work.route.billing === next.route.billing &&
		prior.work.lane === next.lane
	);
}
export function expire(item: Entry, now: number) {
	if (item.state === "leased" && item.lease && item.lease.leaseUntil <= now) {
		item.state =
			item.attempt >= item.work.task.maxAttempts ? "dead" : "waiting";
	}
	if (
		item.state === "waiting" &&
		Math.max(now, item.available) >= item.work.task.deadline
	)
		item.state = "dead";
}
export function terminal(checkpoint: AgentCheckpoint) {
	switch (checkpoint.state) {
		case "completed":
			return "done";
		case "cancelled":
		case "denied":
		case "superseded":
			return "cancelled";
		case "expired":
		case "failed":
			return "dead";
		default:
			return undefined;
	}
}
export function projection() {
	let timestamp = 0;
	const entries = new Map<string, Entry>();
	const retired = new Set<string>();
	function retire(id: string) {
		entries.delete(id);
		retired.add(id);
	}
	const turns = new Map<string, number>();
	function apply(row: EventEnvelope) {
		const meta = row.meta;
		if (!isJsonNumber(meta?.at) || !positive(meta.at) || meta.at < timestamp)
			throw new FatalError("invalid dispatch instant");
		timestamp = meta.at;
		if (row.type === "agent.WorkQueued") {
			const work = workFrom(row);
			const id = agentTaskDigest(work.task);
			if (work.task.tenant !== row.tenant || entries.has(id) || retired.has(id))
				throw new FatalError("invalid queue binding");
			if (meta?.prior !== undefined) {
				const prior = isJsonString(meta.prior)
					? entries.get(meta.prior)
					: undefined;
				if (prior) expire(prior, timestamp);
				if (!prior || !recoverable(prior, work))
					throw new FatalError("invalid recovery");
				retire(agentTaskDigest(prior.work.task));
			}
			entries.set(id, {
				work,
				state: "waiting",
				available: work.availableAt,
				attempt: 0,
			});
			return;
		}
		if (row.type === "agent.WorkCancelled" && isJsonString(meta?.task)) {
			const item = entries.get(meta.task);
			if (!item || (item.state !== "waiting" && item.state !== "leased"))
				throw new FatalError("invalid cancellation");
			retire(meta.task);
			return;
		}
		if (row.type === "agent.WorkClosed") {
			const checkpoint = parseAgentCheckpoint(row.data);
			const item = entries.get(checkpoint.taskDigest);
			if (item) expire(item, timestamp);
			const state = terminal(checkpoint);
			if (item?.state !== "waiting" || !state)
				throw new FatalError("invalid terminal checkpoint");
			if (state === "dead") item.state = state;
			else retire(checkpoint.taskDigest);
			return;
		}
		const lease = parseAgentDelivery(row.data);
		const item = entries.get(lease.taskDigest);
		if (!item) throw new FatalError("missing queue item");
		expire(item, timestamp);
		if (row.type === "agent.WorkLeased") {
			if (
				item.state !== "waiting" ||
				lease.leaseUntil <= timestamp ||
				item.available > timestamp ||
				lease.epoch !== item.attempt + 1 ||
				lease.epoch > item.work.task.maxAttempts ||
				lease.leaseUntil > item.work.task.deadline ||
				!isJsonString(meta?.generation) ||
				!meta.generation ||
				!isJsonNumber(meta.retryAt) ||
				!positive(meta.retryAt) ||
				meta.retryAt <= lease.leaseUntil
			)
				throw new FatalError("invalid lease");
			item.state = "leased";
			item.lease = lease;
			item.available = meta.retryAt;
			item.generation = meta.generation;
			item.attempt = lease.epoch;
			turns.set(item.work.task.owner, row.seq);
			return;
		}
		if (item.state !== "leased" || !same(item.lease, lease))
			throw new FatalError("stale lease");
		if (row.type === "agent.WorkCompleted") retire(lease.taskDigest);
		else if (row.type === "agent.WorkFailed") item.state = "dead";
		else if (
			row.type === "agent.WorkDeferred" &&
			isJsonNumber(meta?.available) &&
			positive(meta.available) &&
			item.attempt < item.work.task.maxAttempts
		) {
			item.state = "waiting";
			item.available = meta.available;
		} else throw new FatalError("invalid dispatch transition");
	}
	function snapshot(now: number) {
		if (now < timestamp) throw new FatalError("dispatch clock regressed");
		const active = new Map<string, Entry>();
		const rotation = new Map<string, number>();
		for (const [id, item] of entries) {
			const copy = { ...item };
			expire(copy, now);
			active.set(id, copy);
			const owner = item.work.task.owner;
			rotation.set(owner, turns.get(owner) ?? 0);
		}
		return {
			entries: active,
			turns: rotation,
			retired: (id: string) => retired.has(id),
		};
	}
	return { apply, snapshot };
}
